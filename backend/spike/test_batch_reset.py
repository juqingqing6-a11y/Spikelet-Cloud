import json
from unittest.mock import patch

from django.test import Client, RequestFactory, SimpleTestCase, TestCase, override_settings

from spike import views
from spike.batch_progress import BatchProgress
from spike.test_batch_recovery import Session


class BatchResetTests(SimpleTestCase):
    def setUp(self):
        self.store = BatchProgress()
        p = patch.object(views, '_BATCH_PROGRESS', self.store)
        p.start(); self.addCleanup(p.stop)
        self.store.claim('owner', 'old', 'spike-yolo', 5, owner=('inert', '1'))
        self.store.update('owner:old', status='cancelled', done=True, results=[{}, {}],
            _download={'batch_task_id': 'old', 'batch_traits_folder': 'batch_traits/kept', 'batch_image_ids': [1, 2]})
        self.store.release('owner', 'old')

    def request(self, task='old', key='owner'):
        req = RequestFactory().post('/analyse/reset/', {'task_id': task})
        req.session = Session(key)
        req.session.update({'batch_task_id': task, 'batch_traits_folder': 'batch_traits/kept', 'batch_image_ids': [1, 2]})
        return req

    def test_reset_dismisses_recovery_and_download_without_deleting_results(self):
        req = self.request()
        self.assertEqual(views.analyse_reset(req).status_code, 200)
        self.assertFalse(self.store.discover('owner'))
        self.assertEqual(len(self.store.get('owner:old')['results']), 2)
        self.assertNotIn('batch_image_ids', req.session)
        self.assertFalse(self.store.is_latest('owner', 'old'))
        self.assertEqual(views.analyse_reset(req).status_code, 200, 'Repeated reset is safe')
        refresh = RequestFactory().get('/analyse/status/'); refresh.session = req.session
        self.assertEqual(json.loads(views.analyse_status(refresh).content)['status'], 'waiting')
        self.assertTrue(self.store.claim('owner', 'new', 'yolov8', 3, owner=('inert', '1'))[0])

    def test_running_or_newer_batch_cannot_be_cleared_by_old_page(self):
        self.store.claim('owner', 'new', 'spike-yolo', 3, owner=('inert', '1'))
        response = views.analyse_reset(self.request())
        self.assertEqual(response.status_code, 409)
        self.assertEqual(json.loads(response.content)['active_task']['task_id'], 'new')
        self.store.update('owner:new', status='finished', done=True)
        self.store.release('owner', 'new')
        self.assertEqual(views.analyse_reset(self.request()).status_code, 409)
        self.assertTrue(self.store.is_latest('owner', 'new'))

    def test_authentication_session_and_csrf_boundaries(self):
        req = self.request(); req.session.clear()
        self.assertEqual(views.analyse_reset(req).status_code, 401)
        self.assertEqual(views.analyse_reset(self.request(key='foreign')).status_code, 404)
        req = self.request(); req.session['user_info']['user'] = 'different'
        self.assertEqual(views.analyse_reset(req).status_code, 404)
        self.assertEqual(views.analyse_reset(self.request('../bad')).status_code, 400)
        self.assertEqual(views.analyse_reset(RequestFactory().get('/analyse/reset/')).status_code, 405)
        self.assertEqual(Client(enforce_csrf_checks=True).post('/analyse/reset/', {'task_id': 'old'}).status_code, 403)


@override_settings(ALLOWED_HOSTS=['testserver'])
class ResetSessionTests(TestCase):
    def test_cancelled_reset_refresh_and_new_submission_with_real_session(self):
        from django.core.files.uploadedfile import SimpleUploadedFile
        from PIL import Image
        import io
        store = BatchProgress()
        session = self.client.session
        session['user_info'] = {'user': 'inert', 'role': '1'}; session.save()
        store.claim(session.session_key, 'old', 'spike-yolo', 5, owner=('inert', '1'))
        store.update(session.session_key + ':old', status='cancelled', done=True, results=[{}, {}],
            _download={'batch_task_id': 'old', 'batch_traits_folder': 'batch_traits/kept', 'batch_image_ids': [1, 2]})
        store.release(session.session_key, 'old')
        with patch.object(views, '_BATCH_PROGRESS', store):
            self.assertTrue(self.client.get('/analyse/status/').json()['download_ready'])
            page = self.client.get('/atest/').content.decode()
            self.assertIn('<button type="button" value="重置"', page)
            self.assertNotIn('onclick="location.reload()"', page)
            self.assertEqual(self.client.post('/analyse/reset/', {'task_id': 'old'}).status_code, 200)
            self.assertNotIn('batch_image_ids', self.client.session)
            self.assertEqual(self.client.get('/analyse/status/').json()['status'], 'waiting')
            self.assertFalse(self.client.get('/analyse/status/', {'task_id': 'old'}).json()['download_ready'])
            self.assertNotIn('batch_image_ids', self.client.session)
            image = io.BytesIO(); Image.new('RGB', (24, 24)).save(image, format='PNG')
            def worker(request, key, images, model, task, rows):
                self.assertEqual(task, 'new')
                self.assertFalse(store.get(key)['cancel_requested'])
                return {'task_id': task, 'status': 'finished', 'results': []}
            with patch.object(views, '_run_batch_analysis', side_effect=worker):
                response = self.client.post('/analyse/', {'task_id': 'new', 'model': 'spike-yolo',
                    'file': SimpleUploadedFile('new.png', image.getvalue(), content_type='image/png')})
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.json()['task_id'], 'new')
