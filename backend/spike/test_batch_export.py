from concurrent.futures import ThreadPoolExecutor
import io
from pathlib import Path
import tempfile
from unittest.mock import patch
import zipfile

from django.test import SimpleTestCase, TestCase, override_settings

from spike.batch_export import archive_for, ArchiveChanged, DETAIL_NAME, prune
from spike import views
from spike.models import User, Group, Batches, Download


class ArchiveTests(SimpleTestCase):
    def test_cache_cleanup_preserves_current_and_unrelated_files(self):
        import os
        with tempfile.TemporaryDirectory() as directory:
            cache = Path(directory)
            keep = cache / ('a' * 64 + '.zip'); keep.write_bytes(b'current')
            old = cache / ('b' * 64 + '.zip'); old.write_bytes(b'expired')
            unrelated = cache / 'original-results.zip'; unrelated.write_bytes(b'untouched')
            os.utime(old, (1, 1))
            prune(cache, keep, max_bytes=1)
            self.assertTrue(keep.exists())
            self.assertFalse(old.exists())
            self.assertEqual(unrelated.read_bytes(), b'untouched')

    def test_contents_cache_and_invalidation(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory); folder = root / 'results'; folder.mkdir()
            (folder / 'grain.jpg').write_bytes(b'unchanged-image-bytes')
            (folder / 'TraitsOfSpikes.csv').write_text('summary')
            (folder / 'old_TraitsOfCompleteSpikelets.csv').write_text('stale')
            args = (folder, b'current-traits', root / 'cache', ['owner', [1]])
            path, token, hit = archive_for(*args)
            self.assertFalse(hit)
            with zipfile.ZipFile(path) as archive:
                self.assertEqual(set(archive.namelist()), {'grain.jpg', 'TraitsOfSpikes.csv', DETAIL_NAME})
                self.assertEqual(archive.read('grain.jpg'), b'unchanged-image-bytes')
                self.assertEqual(archive.read(DETAIL_NAME), b'current-traits')
                self.assertEqual(archive.getinfo('grain.jpg').compress_type, zipfile.ZIP_STORED)
                self.assertIsNone(archive.testzip())
            self.assertTrue(archive_for(*args)[2])
            with self.assertRaises(ArchiveChanged):
                archive_for(folder, b'changed-traits', root / 'cache', ['owner', [1]], token)
            with self.assertRaises(ArchiveChanged):
                archive_for(folder, b'current-traits', root / 'cache', ['different-owner', [1]], token)
            (folder / 'grain.jpg').write_bytes(b'new-image-bytes')
            self.assertNotEqual(archive_for(*args)[1], token)

    def test_parallel_requests_never_expose_partial_zip(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory); folder = root / 'results'; folder.mkdir()
            (folder / 'image.png').write_bytes(b'unchanged-png')
            with ThreadPoolExecutor(max_workers=4) as pool:
                results = list(pool.map(lambda _: archive_for(folder, b'csv', root / 'cache', 'owner'), range(4)))
            self.assertEqual(len({token for _, token, _ in results}), 1)
            self.assertEqual(sum(not hit for _, _, hit in results), 1)
            self.assertFalse(list((root / 'cache').glob('*.tmp')))
            with zipfile.ZipFile(results[0][0]) as archive:
                self.assertIsNone(archive.testzip())


@override_settings(ALLOWED_HOSTS=['testserver'])
class ExportViewTests(TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        self.folder = self.root / 'static' / 'batch_traits' / 'fixture'
        self.folder.mkdir(parents=True)
        (self.folder / 'image.jpg').write_bytes(b'image-fixture')
        (self.folder / 'TraitsOfSpikes.csv').write_text('summary')
        role = Group.objects.create(role='1', description='fixture')
        self.user = User.objects.create(user='fixture', email='fixture@example.invalid', password='inert', role=role)
        self.image = Batches.objects.create(user=self.user, pic='image.jpg', target_pic='', result_pic='', spike_pic='')
        fields = {field.name: '1' for field in Download._meta.fields if field.get_internal_type() == 'CharField'}
        Download.objects.bulk_create([Download(image=self.image, **fields) for _ in range(10)])
        session = self.client.session
        session.update({'user_info': {'user': self.user.user, 'role': '1'},
                        'batch_traits_folder': 'batch_traits/fixture', 'batch_image_ids': [self.image.id]})
        session.save()
        self.source = patch.object(views, '__file__', str(self.root / 'spike' / 'views.py'))
        self.source.start()

    def tearDown(self):
        self.source.stop()
        self.temporary.cleanup()

    def test_csv_uses_one_query_instead_of_one_query_per_grain(self):
        stream = io.StringIO()
        with self.assertNumQueries(1):
            views.create_csv_file(self.folder, DETAIL_NAME, [self.image.id], stream=stream)
        self.assertEqual(len(stream.getvalue().splitlines()), 11)
        self.assertFalse((self.folder / DETAIL_NAME).exists())

    def test_head_then_cached_get_and_old_batch_token(self):
        response = self.client.head('/download/')
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response['X-Batch-Archive-Cache'], 'MISS')
        token = response['X-Batch-Download-Token']; response.close()
        response = self.client.get('/download/', {'archive': token})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response['X-Batch-Archive-Cache'], 'HIT')
        data = b''.join(response.streaming_content); response.close()
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            self.assertEqual(len(archive.read(DETAIL_NAME).splitlines()), 11)
        (self.folder / 'image.jpg').write_bytes(b'replaced')
        response = self.client.get('/download/', {'archive': token})
        self.assertEqual(response.status_code, 409)

    def test_foreign_batch_ids_and_path_escape_are_rejected(self):
        other = User.objects.create(user='other', email='other@example.invalid', password='inert', role=self.user.role)
        foreign = Batches.objects.create(user=other, pic='other.jpg')
        session = self.client.session; session['batch_image_ids'] = [foreign.id]; session.save()
        self.assertEqual(self.client.get('/download/').status_code, 403)
        session = self.client.session; session['batch_traits_folder'] = '../../outside'; session.save()
        self.assertEqual(self.client.get('/download/').status_code, 403)

    def test_anonymous_and_missing_results(self):
        self.client.cookies.clear()
        self.assertEqual(self.client.get('/download/').status_code, 401)
