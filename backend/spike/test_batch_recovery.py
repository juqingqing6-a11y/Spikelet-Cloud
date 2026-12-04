"""Recovery regression without loading weights or performing GPU inference."""
from concurrent.futures import ThreadPoolExecutor
import io
import json
import threading
from unittest.mock import patch

from django.core.files.uploadedfile import SimpleUploadedFile
from django.test import RequestFactory, SimpleTestCase
from PIL import Image

from spike import views
from spike.batch_progress import BatchProgress


class Session(dict):
    def __init__(self, key='owner'):
        super().__init__(user_info={'user': 'inert', 'role': '1'})
        self.session_key = key

    def save(self):
        pass


class BatchRecoveryTests(SimpleTestCase):
    def setUp(self):
        self.now = 1000
        self.store = BatchProgress(clock=lambda: self.now)
        self.patcher = patch.object(views, '_BATCH_PROGRESS', self.store)
        self.patcher.start()
        self.addCleanup(self.patcher.stop)
        self.factory = RequestFactory()

    def request(self, task=None, session='owner'):
        req = self.factory.get('/analyse/status/', {'task_id': task} if task else {})
        req.session = Session(session)
        return req

    def status(self, task=None, session='owner'):
        return json.loads(views.analyse_status(self.request(task, session)).content)

    def test_discovery_and_explicit_ids_are_session_scoped(self):
        self.store.claim('owner', 'first', 'spike-yolo', 50, owner=('inert', '1'))
        self.store.update('owner:first', status='running', index=24, results=[{}] * 23)
        state = self.status()
        self.assertEqual((state['task_id'], state['total'], len(state['results'])), ('first', 50, 23))
        self.assertEqual(self.status('first', 'stranger')['status'], 'waiting')
        self.assertEqual(self.status(session='stranger')['status'], 'waiting')
        self.assertEqual(state['started_at'], 1000)
        self.assertEqual(state['server_time'], 1000)

    def test_different_login_in_same_session_cannot_discover_previous_owner(self):
        self.store.claim('owner', 'private', 'spike-yolo', 3, owner=('another-user', '1'))
        self.assertEqual(self.status()['status'], 'waiting')
        self.assertEqual(self.status('private')['status'], 'waiting')
        image = io.BytesIO(); Image.new('RGB', (24, 24)).save(image, format='PNG')
        request = self.factory.post('/analyse/', {'model': 'spike-yolo', 'task_id': 'different',
            'file': SimpleUploadedFile('inert.png', image.getvalue(), content_type='image/png')})
        request.session = Session()
        response = views.new_analyse(request)
        self.assertEqual(response.status_code, 409)
        self.assertNotIn('active_task', json.loads(response.content))

    def test_one_atomic_claim_and_no_queued_duplicate(self):
        with ThreadPoolExecutor(max_workers=8) as pool:
            claims = list(pool.map(lambda n: self.store.claim('owner', str(n), 'spike-yolo', n + 1, owner=('inert', '1')), range(8)))
        self.assertEqual(sum(ok for ok, _ in claims), 1)
        task = self.store.discover('owner')['task_id']
        self.store.release('owner', 'different')
        self.assertFalse(self.store.claim('owner', 'next', 'yolov8', 3, owner=('inert', '1'))[0])
        self.store.release('owner', task)
        self.assertTrue(self.store.claim('owner', 'next', 'yolov8', 3, owner=('inert', '1'))[0])

    def test_completed_recovery_restores_download_without_exposing_metadata(self):
        self.store.claim('owner', 'first', 'spike-yolo', 1, owner=('inert', '1'))
        context = {'batch_task_id': 'first', 'batch_traits_folder': 'batch_traits/inert', 'batch_image_ids': [12]}
        self.store.update('owner:first', status='finished', done=True, _download=context)
        self.store.release('owner', 'first')
        req = self.request()
        response = views.analyse_status(req)
        self.assertEqual(req.session['batch_image_ids'], [12])
        self.assertNotIn('_download', json.loads(response.content))
        self.assertTrue(json.loads(response.content)['download_ready'])
        self.assertEqual(response['Cache-Control'], 'private, no-store')
        self.store.claim('owner', 'second', 'yolov8', 3, owner=('inert', '1'))
        old = self.request('first')
        self.assertFalse(json.loads(views.analyse_status(old).content)['download_ready'])
        self.assertNotIn('batch_image_ids', old.session, 'Old tabs cannot replace the latest download')

    def test_retention_expires_completed_tasks_but_not_running_work(self):
        self.store.claim('owner', 'first', 'spike-yolo', 50, owner=('inert', '1'))
        self.now += 7200
        self.assertEqual(self.status()['task_id'], 'first')
        self.store.update('owner:first', status='finished', done=True)
        self.store.release('owner', 'first')
        self.now += 3601
        self.assertEqual(self.status()['status'], 'waiting')

    def test_anonymous_discovery_and_stream_are_rejected(self):
        req = self.request(); req.session.clear()
        self.assertEqual(views.analyse_status(req).status_code, 401)
        self.assertEqual(views.analyse_progress(req).status_code, 401)

    def test_stream_heartbeats_include_current_state_during_long_image(self):
        self.store.claim('owner', 'first', 'spike-yolo', 50, owner=('inert', '1'))
        response = views.analyse_progress(self.request('first'))
        stream = iter(response.streaming_content)
        next(stream)  # Initial ping.
        first = next(stream)
        self.assertIn(b'"task_id": "first"', first)
        next(stream)  # Comment heartbeat.
        with patch.object(views.time, 'sleep'), patch.object(views.time, 'monotonic', return_value=1e12):
            second = next(stream)
        self.assertIn(b'"task_id": "first"', second)
        response.close()

    def test_refresh_conflict_and_next_batch_without_gpu(self):
        entered = threading.Event(); release = threading.Event()
        image = io.BytesIO(); Image.new('RGB', (24, 24)).save(image, format='PNG')

        def post(task, count):
            req = self.factory.post('/analyse/', {'model': 'spike-yolo', 'task_id': task,
                'file': [SimpleUploadedFile(str(i) + '.png', image.getvalue(), content_type='image/png') for i in range(count)]})
            req.session = Session()
            return req

        def worker(req, key, images, model, task, rows):
            entered.set()
            if not release.wait(5):
                raise RuntimeError('Test release timed out')
            rows.append({'name': 'inert.png'})
            return {'task_id': task, 'status': 'finished', 'results': rows}

        with patch.object(views, '_run_batch_analysis', side_effect=worker), ThreadPoolExecutor(max_workers=1) as pool:
            original = pool.submit(views.new_analyse, post('first', 2))
            try:
                self.assertTrue(entered.wait(2))
                self.assertEqual(self.status()['task_id'], 'first')
                conflict = views.new_analyse(post('second', 1))
                self.assertEqual(conflict.status_code, 409)
                state = json.loads(conflict.content)['active_task']
                self.assertEqual((state['task_id'], state['total']), ('first', 2))
                self.assertEqual(len(self.store.states), 1)
            finally:
                release.set()
            self.assertEqual(original.result(timeout=5).status_code, 200)
            self.assertTrue(self.status()['done'])
            self.assertEqual(views.new_analyse(post('second', 1)).status_code, 200)

    def test_failure_releases_slot_and_preserves_partial_context(self):
        self.store.claim('owner', 'failed', 'spike-yolo', 3, owner=('inert', '1'))
        self.store.update('owner:failed', _download={'batch_image_ids': [1]})
        req = self.request()
        with patch.object(views.logger, 'error'):
            row = {'name': 'one.png', 'filename': 'one.png', 'number': 1, 'complete_count': 1}
            response = views._batch_failure(req, 'owner:failed', 'failed', [row], RuntimeError('inert'))
        self.store.release('owner', 'failed')
        self.assertEqual(response.status_code, 500)
        self.assertTrue(self.status()['done'])
        self.assertTrue(self.store.claim('owner', 'next', 'yolov8', 1, owner=('inert', '1'))[0])
