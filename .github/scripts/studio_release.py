"""Prepare Studio archives from a successful release, or let the normal build run."""
import hashlib
import io
import json
import os
import subprocess
import sys
import zipfile
from pathlib import Path

WORKFLOW = '.github/workflows/release.yml'
ARCHIVES = {'web': 'cuelo-studio-web.tar.gz', 'desktop': 'cuelo-studio-linux-x64.tar.gz'}


def build_name(tree='HEAD'):
    # Git tree IDs include paths and modes. The workflow pins the OS, Rust and Bun.
    inputs = subprocess.check_output([
        'git', 'ls-tree', '-z', tree, '--', WORKFLOW, '.github/scripts/studio_release.py',
        'native/studio', 'native/bindgen.mjs', 'native/notices.mjs', 'native/.cargo', 'native/Cargo.toml',
        'native/Cargo.lock', 'public/studio', 'LICENSE', '.gitattributes', '.gitmodules', '.cargo',
        'Cargo.toml', 'Cargo.lock', 'rust-toolchain', 'rust-toolchain.toml', 'bunfig.toml', 'tsconfig.json',
    ])
    return 'studio-' + hashlib.sha256(inputs).hexdigest()


def api(path):
    url = f'repos/{os.environ["GITHUB_REPOSITORY"]}/actions/{path}'
    return subprocess.check_output(['gh', 'api', url], timeout=30 if path.endswith('/zip') else 10)


def trusted(run, repo_id):
    return (run['path'] == WORKFLOW and run['event'] == 'workflow_run' and run['head_branch'] == 'main'
            and run['repository']['id'] == run['head_repository']['id'] == repo_id
            and run['status'] == 'completed' and run['conclusion'] == 'success')


def verified_files(data, digest, version):
    if 'sha256:' + hashlib.sha256(data).hexdigest() != digest:
        raise ValueError('Actions artifact digest mismatch')
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        if sorted(archive.namelist()) != sorted(['studio.json', *ARCHIVES.values()]):
            raise ValueError('Unexpected Studio archive members')
        manifest = json.loads(archive.read('studio.json'))
        # Never extract paths from the zip or run a downloaded renderer.
        files = {}
        for target, name in ARCHIVES.items():
            body = archive.read(name)
            if not body or manifest[target] != {'name': name, 'size': len(body), 'sha256': hashlib.sha256(body).hexdigest()}:
                raise ValueError(f'Invalid Studio archive: {name}')
            files[name] = body
        # generate.mjs writes the app version only after both archives are complete.
        current = {'version': version, 'web': manifest['web'], 'desktop': manifest['desktop']}
        files['studio.json'] = (json.dumps(current, indent=2) + '\n').encode()
        return files


def restore(name, version):
    # Prefer rebuilding to spending time searching through failed or expired releases.
    artifacts = json.loads(api(f'artifacts?name={name}&per_page=1'))['artifacts']
    if not artifacts:
        return None
    item = artifacts[0]
    if item['expired'] is not False or item['name'] != name:
        return None
    run_id = item['workflow_run']['id']
    if not trusted(json.loads(api(f'runs/{run_id}')), int(os.environ['GITHUB_REPOSITORY_ID'])):
        return None
    files = verified_files(api(f'artifacts/{item["id"]}/zip'), item['digest'], version)
    print(f'Reusing verified Studio archives from release run {run_id}')
    return files


def main():
    name = 'studio'
    files = None
    if os.environ['GITHUB_EVENT_NAME'] == 'workflow_run':
        try:
            name = build_name()
            files = restore(name, json.loads(Path('package.json').read_text())['version'])
        except Exception as error:
            # No bytes have been written yet. The source build and all writes must still succeed.
            print(f'::warning::Studio reuse unavailable, rebuilding ({type(error).__name__}: {error})')
    if files:
        out = Path(sys.argv[1])
        out.mkdir()
        for filename, body in files.items():
            (out / filename).write_bytes(body)
    else:
        print(f'Building Studio from source: {name}')
    with open(os.environ['GITHUB_OUTPUT'], 'a') as output:
        # A copy must not extend the seven-day lifetime of a fresh build.
        print('artifact=' + ('studio' if files else name), file=output)
        print('reused=' + ('true' if files else 'false'), file=output)


if __name__ == '__main__':
    main()
