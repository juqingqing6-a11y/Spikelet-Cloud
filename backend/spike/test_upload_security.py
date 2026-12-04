"""Security regression tests use inert fixtures and never start model inference."""
import io
from types import SimpleNamespace
from pathlib import Path
import tempfile
from unittest.mock import patch

from django.core.files.uploadedfile import SimpleUploadedFile
from django.test import Client, RequestFactory, SimpleTestCase, override_settings
from PIL import Image

from spike import single_runtime, views
from spike.upload_security import UploadRejected, validate_images


def image_file(name='grain.png', fmt='PNG'):
    output = io.BytesIO()
    Image.new('RGB', (32, 24), (50, 140, 10)).save(output, format=fmt)
    return SimpleUploadedFile(name, output.getvalue(), content_type='image/png')


class UploadValidationTests(SimpleTestCase):
    def test_preserves_image_bytes_and_stream_position(self):
        for name, fmt in [('grain.png', 'PNG'), ('grain.jpg', 'JPEG'), ('grain.JPEG', 'JPEG')]:
            with self.subTest(name=name):
                uploaded = image_file(name, fmt)
                original = uploaded.read()
                validate_images([uploaded], single=True)
                self.assertEqual(uploaded.tell(), 0)
                self.assertEqual(uploaded.read(), original)

    def test_rejects_scripts_and_forged_image_extensions(self):
        for name, data in [('note.php', b'inert text'), ('fake.jpg', b'inert text'),
                           ('fake.png', b'\x89PNG\r\n\x1a\nnot-a-real-image')]:
            with self.subTest(name=name), self.assertRaises(UploadRejected):
                validate_images([SimpleUploadedFile(name, data, content_type='image/jpeg')])

    def test_rejects_extension_mismatch_and_unsafe_names(self):
        for name in ['grain.jpg', 'grain.php.png', '.grain.png', 'dir\\grain.png', 'grain:1.png']:
            with self.subTest(name=name), self.assertRaises(UploadRejected):
                uploaded = image_file(name)
                # UploadedFile strips Windows basenames on Windows, but not Linux.
                uploaded._name = name
                validate_images([uploaded])

    @override_settings(RGPAS_MAX_IMAGE_BYTES=10)
    def test_size_limit(self):
        with self.assertRaises(UploadRejected) as result:
            validate_images([image_file()])
        self.assertEqual(result.exception.status, 413)

    @override_settings(RGPAS_MAX_BATCH_BYTES=100)
    def test_total_limit(self):
        with self.assertRaises(UploadRejected):
            validate_images([image_file(), image_file()])

    def test_batch_count_limit_and_single_count(self):
        with self.assertRaises(UploadRejected):
            validate_images([image_file()] * 51)
        with self.assertRaises(UploadRejected):
            validate_images([image_file(), image_file()], single=True)

    @override_settings(RGPAS_MAX_IMAGE_PIXELS=100)
    def test_pixel_limit(self):
        with self.assertRaises(UploadRejected):
            validate_images([image_file()])


@override_settings(ALLOWED_HOSTS=['testserver'])
class UploadEndpointTests(SimpleTestCase):
    def test_retired_endpoint_has_no_form_and_cannot_write(self):
        client = Client()
        for method in ['get', 'post', 'put', 'patch', 'delete']:
            response = getattr(client, method)('/upload/')
            self.assertEqual(response.status_code, 410)
            self.assertNotIn(b'<form', response.content)
        # A real multipart submission also cannot restore the retired demo.
        self.assertEqual(client.post('/upload/', {'file': image_file()}).status_code, 410)

    def test_password_recovery_never_queries_user_or_discloses_password(self):
        with patch.object(views.User.objects, 'get', side_effect=AssertionError('No credential lookup')):
            response = Client().post('/forget/', {'username': 'inert', 'email': 'inert@example.com'})
        self.assertEqual(response.status_code, 410)
        self.assertNotIn('password', response.json())

    def test_anonymous_analysis_is_rejected_before_files_are_read(self):
        class NoBody:
            method = 'POST'
            session = {}

            @property
            def FILES(self):
                raise AssertionError('Anonymous request must not parse files')

        self.assertEqual(single_runtime.count_view(NoBody()).status_code, 401)
        self.assertEqual(views.new_analyse(NoBody()).status_code, 401)

    def test_authenticated_invalid_single_never_creates_job_or_launches_worker(self):
        request = RequestFactory().post('/test/', {
            'model': 'spike-yolo', 'file': SimpleUploadedFile('fake.jpg', b'inert'),
        })
        request.session = SimpleNamespace()
        with patch.object(single_runtime, '_owner', return_value=(('session', 'inert', '1'), {'user': 'inert'})), \
                patch.object(single_runtime.JOBS, 'begin') as begin, \
                patch.object(single_runtime, '_launch') as launch:
            response = single_runtime.count_view(request)
        self.assertEqual(response.status_code, 400)
        begin.assert_not_called()
        launch.assert_not_called()

    def test_authenticated_invalid_batch_never_starts_analysis(self):
        request = RequestFactory().post('/analyse/', {
            'model': 'spike-yolo', 'file': SimpleUploadedFile('fake.jpg', b'inert'),
        })
        request.session = {'user_info': {'user': 'inert'}}
        with patch.object(views, '_run_batch_analysis') as run:
            response = views.new_analyse(request)
        self.assertEqual(response.status_code, 400)
        run.assert_not_called()

    def test_valid_single_preserves_upload_and_can_be_queued(self):
        class Session(dict):
            session_key = 'inert-session'

        request = RequestFactory().post('/test/', {
            'model': 'spike-yolo', 'file': image_file(), 'task_id': 'inert-valid-upload-12345',
        })
        expected = request.FILES['file'].read()
        request.FILES['file'].seek(0)
        request.session = Session(user_info={'user': 'inert', 'role': '1'})
        with tempfile.TemporaryDirectory() as temporary, \
                patch.object(single_runtime, 'JOBS', single_runtime.JobStore()), \
                patch.object(single_runtime, '_views') as source, \
                patch.object(single_runtime, '_launch') as launch:
            source.return_value.get_base_paths.return_value = (temporary, temporary)
            response = single_runtime.count_view(request)
            self.assertEqual(response.status_code, 202)
            saved = Path(temporary) / 'single_yolo' / 'inert-valid-upload-12345' / 'upload.bin'
            self.assertEqual(saved.read_bytes(), expected)
            launch.assert_called_once()

    def test_user_management_is_restricted_before_database_access(self):
        for view in [views.user_show, views.user_add, views.user_delete, views.user_edit]:
            for info, status in [(None, 401), ({'user': 'inert', 'role': '1'}, 403)]:
                with self.subTest(view=view.__name__, info=info):
                    request = RequestFactory().get('/user_show/')
                    request.session = {'user_info': info}
                    args = (123,) if view is views.user_edit else ()
                    self.assertEqual(view(request, *args).status_code, status)

    def test_administrator_delete_requires_post(self):
        request = RequestFactory().get('/user_delete/?nid=123')
        request.session = {'user_info': {'user': 'inert', 'role': '0'}}
        self.assertEqual(views.user_delete(request).status_code, 405)

    def test_legacy_index_post_cannot_write_media(self):
        request = RequestFactory().post('/index/', {'file': image_file()})
        request.session = {'user_info': {'user': 'inert', 'role': '1'}}
        self.assertEqual(views.index(request).status_code, 405)

    def test_csrf_is_enforced_for_uploads_and_password_recovery(self):
        client = Client(enforce_csrf_checks=True)
        for path in ['/test/', '/analyse/', '/index/', '/upload/', '/forget/']:
            with self.subTest(path=path):
                self.assertEqual(client.post(path, {'file': image_file()}).status_code, 403)
