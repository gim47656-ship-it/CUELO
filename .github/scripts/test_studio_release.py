import hashlib
import io
import json
import subprocess
import tempfile
import unittest
import zipfile
from contextlib import chdir
from pathlib import Path

from studio_release import build_name, trusted, verified_files


def digest(data):
    return hashlib.sha256(data).hexdigest()


WEB = 'cuelo-studio-web.tar.gz'
LINUX = 'cuelo-studio-linux-x64.tar.gz'


def bundle(*, changes=None, extra=None):
    manifest = {
        'version': '1.0.0',
        'web': {'name': WEB, 'size': 3, 'sha256': digest(b'web')},
        'desktop': {'name': LINUX, 'size': 5, 'sha256': digest(b'linux')},
    }
    manifest['desktop'].update(changes or {})
    data = io.BytesIO()
    with zipfile.ZipFile(data, 'w') as archive:
        archive.writestr('studio.json', json.dumps(manifest))
        archive.writestr(WEB, b'web')
        archive.writestr(LINUX, b'linux')
        if extra:
            archive.writestr(extra, b'unexpected')
    return data.getvalue()


class StudioRelease(unittest.TestCase):
    def test_build_inputs_but_not_app_version_invalidate_reuse(self):
        with tempfile.TemporaryDirectory() as temp, chdir(temp):
            subprocess.run(['git', 'init', '-q'], check=True)

            def change(file, text):
                path = Path(file)
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(text)
                subprocess.run(['git', 'add', '--', file], check=True)
                tree = subprocess.check_output(['git', 'write-tree'], text=True).strip()
                return build_name(tree)

            first = change('package.json', '{"version":"1.0.0"}')
            self.assertEqual(first, change('package.json', '{"version":"1.0.1"}'))
            for file in ['native/studio/src/main.rs', 'native/studio/Cargo.lock', 'native/studio/generate.mjs',
                         'native/bindgen.mjs', 'native/notices.mjs', 'public/studio/studio.js', 'LICENSE',
                         '.github/workflows/release.yml', '.github/scripts/studio_release.py']:
                with self.subTest(file=file):
                    self.assertNotEqual(change(file, 'old'), change(file, 'new'))

    def test_only_successful_official_main_releases_are_eligible(self):
        run = {'path': '.github/workflows/release.yml', 'event': 'workflow_run', 'head_branch': 'main',
               'repository': {'id': 7}, 'head_repository': {'id': 7}, 'status': 'completed', 'conclusion': 'success'}
        self.assertTrue(trusted(run, 7))
        for change in [{'path': '.github/workflows/ci.yml'}, {'event': 'workflow_dispatch'}, {'event': 'pull_request'},
                       {'head_branch': 'topic'}, {'head_repository': {'id': 9}}, {'repository': {'id': 9}},
                       {'status': 'in_progress'}, {'conclusion': 'failure'}]:
            with self.subTest(change=change):
                self.assertFalse(trusted(run | change, 7))

    def test_only_version_changes_for_the_next_release(self):
        data = bundle()
        files = verified_files(data, 'sha256:' + digest(data), '1.0.1')
        with zipfile.ZipFile(io.BytesIO(data)) as source:
            old = json.loads(source.read('studio.json'))
        self.assertEqual(json.loads(files.pop('studio.json')), old | {'version': '1.0.1'})
        self.assertEqual(files, {WEB: b'web', LINUX: b'linux'})

    def test_bad_zip_digest_or_bad_member_rejects_the_whole_pair(self):
        with self.assertRaisesRegex(ValueError, 'digest mismatch'):
            verified_files(bundle(), 'sha256:' + digest(b'wrong'), '1.0.1')
        for data in [bundle(changes={'name': WEB}), bundle(changes={'size': 3}),
                     bundle(changes={'sha256': digest(b'wrong')}), bundle(extra='../other')]:
            with self.assertRaises(ValueError):
                verified_files(data, 'sha256:' + digest(data), '1.0.1')
