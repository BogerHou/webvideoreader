"""Package only the loadable extension; never include bridge data or credentials."""
from pathlib import Path
import hashlib
import json
import shutil
import zipfile

ROOT = Path(__file__).resolve().parent
source = ROOT / 'extension'
out = ROOT / 'outputs'
out.mkdir(exist_ok=True)
version = json.loads((source / 'manifest.json').read_text())['version']
names = ['manifest.json', 'background.js', 'connection.js', 'extract.js', 'bilibili.js', 'youtube.js', 'x.js', 'platforms.js', 'reader.js', 'panel.html', 'panel.js', 'panel.css', 'reader-view.html', 'reader-view.js', 'reader-view.css', 'icons/icon-16.png', 'icons/icon-32.png', 'icons/icon-48.png', 'icons/icon-128.png']
directory = out / f'Chrome扩展-{version}'
directory.mkdir(exist_ok=True)
# This is a generated snapshot with an explicit allowlist, not a project copy.
for p in directory.iterdir():
    if p.name not in names:
        raise RuntimeError(f'Unexpected output file: {p.name}; choose a fresh release version.')
archive = out / f'douyin-reader-extension-{version}.zip'
manifest = []
with zipfile.ZipFile(archive, 'w', zipfile.ZIP_DEFLATED) as z:
    for name in names:
        data = (source / name).read_bytes()
        dst = directory / name
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source / name, dst)
        z.writestr(name, data)
        manifest.append({'path': name, 'bytes': len(data), 'sha256': hashlib.sha256(data).hexdigest()})
with zipfile.ZipFile(archive) as z:
    assert z.testzip() is None
    assert set(z.namelist()) == set(names)
    assert all(z.read(name) == (source / name).read_bytes() == (directory / name).read_bytes() for name in names)
(out / 'release-manifest.json').write_text(json.dumps({'version': version, 'files': manifest,
    'archiveSha256': hashlib.sha256(archive.read_bytes()).hexdigest()}, ensure_ascii=False, indent=2)+'\n')
print(f'Created {archive.name}: {len(names)} verified extension files, no data/cache/secrets.')
