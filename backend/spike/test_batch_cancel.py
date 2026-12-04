"""Cancellation lifecycle, resource ownership and security without GPU inference."""
from concurrent.futures import ThreadPoolExecutor
import io
import json
import threading
import time
from unittest.mock import patch

from django.core.files.uploadedfile import SimpleUploadedFile
from django.test import Client, RequestFactory, SimpleTestCase
from PIL import Image

from spike import views
from spike.batch_progress import BatchProgress, BatchCancelled
from spike.batch_runtime import BATCH_LOCK, batch_slot, result_payload
from spike.test_batch_recovery import Session


class BatchCancelTests(SimpleTestCase):
    def setUp(self):
        self.store = BatchProgress()
        patcher = patch.object(views, '_BATCH_PROGRESS', self.store)
        patcher.start(); self.addCleanup(patcher.stop)
        self.factory = RequestFactory()

    def cancel(self, task='first', session='owner', user='inert'):
        request = self.factory.post('/analyse/cancel/', {'task_id': task})
        request.session = Session(session)
        request.session['user_info']['user'] = user
        return views.analyse_cancel(request)

    def post(self, task='first', total=3):
        image = io.BytesIO(); Image.new('RGB', (24, 24)).save(image, format='PNG')
        request = self.factory.post('/analyse/', {'model': 'spike-yolo', 'task_id': task,
            'file': [SimpleUploadedFile(str(i) + '.png', image.getvalue(), content_type='image/png') for i in range(total)]})
        request.session = Session()
        return request

    def claim(self, task='first'):
        self.store.claim('owner', task, 'spike-yolo', 3, owner=('inert', '1'))

    def test_cancel_requires_post_login_valid_id_and_csrf(self):
        request = self.factory.post('/analyse/cancel/')
        request.session = {}
        self.assertEqual(views.analyse_cancel(request).status_code, 401)
        self.assertEqual(views.analyse_cancel(self.factory.get('/analyse/cancel/')).status_code, 405)
        self.assertEqual(self.cancel('').status_code, 400)
        self.assertEqual(self.cancel('../bad').status_code, 400)
        self.assertEqual(Client(enforce_csrf_checks=True).post('/analyse/cancel/', {'task_id': 'first'}).status_code, 403)

    def test_cancel_is_scoped_to_session_and_login_and_is_idempotent(self):
        self.claim()
        self.assertEqual(self.cancel(session='foreign').status_code, 404)
        self.assertEqual(self.cancel(user='different').status_code, 404)
        self.assertFalse(self.store.get('owner:first')['cancel_requested'])
        response = self.cancel()
        self.assertEqual(response.status_code, 202)
        state = json.loads(response.content)
        self.assertTrue(state['cancel_requested'])
        self.assertFalse(state['done'], 'Accepted cancellation is not confirmed completion')
        self.assertNotIn('_owner', state)
        timestamp = state['cancel_requested_at']
        self.assertEqual(json.loads(self.cancel().content)['cancel_requested_at'], timestamp)

    def test_cancelled_queue_exits_while_other_batch_keeps_its_slot(self):
        with batch_slot(), patch.object(views, '_run_batch_analysis') as run, ThreadPoolExecutor(max_workers=1) as pool:
            response = pool.submit(views.new_analyse, self.post())
            deadline = time.monotonic() + 3
            while not self.store.discover('owner') and time.monotonic() < deadline:
                time.sleep(.01)
            self.assertEqual(self.cancel().status_code, 202)
            terminal = response.result(timeout=3)
            self.assertEqual(json.loads(terminal.content)['status'], 'cancelled')
            self.assertEqual(json.loads(terminal.content)['results'], [])
            self.assertTrue(BATCH_LOCK.locked(), 'A cancelled waiter must not release another job lock')
            self.assertNotIn('owner', self.store.active)
            run.assert_not_called()
        self.assertFalse(BATCH_LOCK.locked())

    def test_running_cancel_finishes_current_image_preserves_results_and_allows_next(self):
        entered = threading.Event(); finish_image = threading.Event(); processed = []
        row = {'name': 'one.png', 'filename': 'one.png', 'number': 10, 'complete_count': 2}

        def worker(request, key, images, model, task, rows):
            for index, _ in enumerate(images):
                views._check_batch_cancel(key)
                processed.append(index)
                entered.set()
                if not finish_image.wait(3):
                    raise RuntimeError('Test timed out')
                rows.append(row)
                views.progress_set(key, results=list(rows), progress=33,
                    _download={'batch_task_id': task, 'batch_traits_folder': 'batch_traits/inert', 'batch_image_ids': [12]})
            return result_payload(rows, task, 'finished')

        with patch.object(views, '_run_batch_analysis', side_effect=worker), ThreadPoolExecutor(max_workers=1) as pool:
            future = pool.submit(views.new_analyse, self.post())
            try:
                self.assertTrue(entered.wait(2))
                response = self.cancel()
                self.assertEqual(response.status_code, 202)
                self.assertFalse(self.store.get('owner:first')['done'])
                self.assertEqual(views.new_analyse(self.post('duplicate')).status_code, 409)
                self.assertFalse(future.done(), 'The in-flight image must finish safely before cancellation is confirmed')
            finally:
                finish_image.set()
            response = future.result(timeout=3)
        self.assertEqual(json.loads(response.content)['status'], 'cancelled')
        self.assertEqual(json.loads(response.content)['results'], [row])
        self.assertEqual(processed, [0], 'Later images must not start')
        self.assertFalse(BATCH_LOCK.locked())
        request = RequestFactory().get('/analyse/status/'); request.session = Session()
        state = json.loads(views.analyse_status(request).content)
        self.assertTrue(state['done'] and state['download_ready'])
        self.assertEqual(request.session['batch_image_ids'], [12])
        self.assertEqual(state['progress'], 33, 'Cancellation must not claim 100% completion')
        self.assertEqual(self.cancel().status_code, 200)
        with patch.object(views, '_run_batch_analysis', return_value=result_payload([row], 'next', 'finished')):
            self.assertEqual(views.new_analyse(self.post('next', 1)).status_code, 200)
        self.assertFalse(self.store.get('owner:next')['cancel_requested'])

    def test_late_cancel_does_not_change_an_already_finished_task(self):
        self.claim()
        self.store.update('owner:first', status='finished', done=True, results=[{}, {}, {}])
        self.store.release('owner', 'first')
        state = json.loads(self.cancel().content)
        self.assertEqual(state['status'], 'finished')
        self.assertFalse(state['cancel_requested'])

    def test_cancel_racing_with_last_image_reports_normal_completion(self):
        row = {'filename': 'one.png', 'number': 1, 'complete_count': 1}

        def worker(request, key, images, model, task, rows):
            self.cancel()
            rows.append(row)  # The already-running final image completed.
            return result_payload(rows, task, 'finished')

        with patch.object(views, '_run_batch_analysis', side_effect=worker):
            response = views.new_analyse(self.post(total=1))
        self.assertEqual(json.loads(response.content)['status'], 'finished')
        self.assertEqual(self.store.discover('owner')['progress'], 100)

    def test_exception_during_current_image_is_not_hidden_by_pending_cancel(self):
        def worker(*args):
            self.cancel()
            raise RuntimeError('inert test failure')

        with patch.object(views, '_run_batch_analysis', side_effect=worker), patch.object(views.logger, 'error'):
            response = views.new_analyse(self.post())
        self.assertEqual(response.status_code, 500)
        self.assertEqual(self.store.discover('owner')['status'], 'failed')
        self.assertNotIn('owner', self.store.active)
        self.assertFalse(BATCH_LOCK.locked())

    def test_cancellation_after_acquisition_releases_only_its_own_lock(self):
        calls = []
        def check():
            calls.append(True)
            if len(calls) == 2:
                raise BatchCancelled()
        with self.assertRaises(BatchCancelled), batch_slot(check):
            self.fail('Cancelled job must not enter inference')
        self.assertFalse(BATCH_LOCK.locked())
