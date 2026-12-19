"""Build a self-contained local Mac companion; never bundle user data."""
import json
from pathlib import Path
import platform
import plistlib
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parent
VERSION = json.loads((ROOT / 'extension/manifest.json').read_text())['version']
WORK = ROOT / 'work/helper-build'
OUT = ROOT / 'outputs'
APP = OUT / '视频文字稿助手.app'
WORK.mkdir(parents=True, exist_ok=True)
OUT.mkdir(exist_ok=True)
python = ROOT / 'work/helper-build-env/bin/python'
if not python.exists():
    subprocess.run([sys.executable, '-m', 'venv', str(python.parent.parent)], check=True)
    subprocess.run([str(python), '-m', 'pip', 'install', '-r', str(ROOT/'native/requirements-build.txt')], check=True)
# The extension snapshot is a strict allowlist, excluding any local cache.
assets = WORK / 'assets/extension'
if assets.exists():
    shutil.rmtree(assets)
assets.mkdir(parents=True, exist_ok=True)
for name in ['manifest.json', 'background.js', 'connection.js', 'panel.html', 'panel.css', 'panel.js', 'reader-view.html', 'reader-view.js', 'reader-view.css', 'extract.js', 'reader.js', 'bilibili.js', 'youtube.js', 'x.js', 'platforms.js', 'icons/icon-16.png', 'icons/icon-32.png', 'icons/icon-48.png', 'icons/icon-128.png']:
    dst = assets/name
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(ROOT/'extension'/name, dst)
spec = WORK / 'ReaderEngine.spec'
spec.write_text(f"""a = Analysis([{str(ROOT/'helper_engine.py')!r}], pathex=[{str(ROOT)!r}], binaries=[],
    datas=[({str(assets)!r}, 'extension')], hiddenimports=['server', 'asr_engine', 'media_resolver', 'certifi'])
pyz = PYZ(a.pure)
exe = EXE(pyz, a.scripts, [], exclude_binaries=True, name='ReaderEngine', console=True, upx=False)
coll = COLLECT(exe, a.binaries, a.datas, name='ReaderEngine', upx=False)
app = BUNDLE(coll, name='ReaderEngine.app', bundle_identifier='com.videotranscript.engine',
    info_plist={{'LSBackgroundOnly': True, 'CFBundleShortVersionString': '{VERSION}'}})
""")
subprocess.run([str(python), '-m', 'PyInstaller', '--noconfirm', '--clean',
    '--distpath', str(WORK/'dist'), '--workpath', str(WORK/'pyinstaller'), str(spec)], check=True, cwd=ROOT)
if APP.exists():
    shutil.rmtree(APP)
macos = APP / 'Contents/MacOS'; macos.mkdir(parents=True)
resources = APP / 'Contents/Resources'; resources.mkdir()
helpers = APP / 'Contents/Helpers'; helpers.mkdir()
shutil.copytree(WORK/'dist/ReaderEngine.app', helpers/'ReaderEngine.app', symlinks=True)
subprocess.run(['/usr/bin/swiftc', str(ROOT/'native/HelperApp.swift'), '-O', '-o', str(macos/'VideoTranscriptHelper'), '-framework', 'AppKit'], check=True)
subprocess.run(['/usr/bin/swift', str(ROOT/'native/MakeIcon.swift'), str(WORK/'AppIcon.iconset')], check=True)
subprocess.run(['/usr/bin/iconutil', '-c', 'icns', str(WORK/'AppIcon.iconset'), '-o', str(resources/'AppIcon.icns')], check=True)
info = {'CFBundleIconFile': 'AppIcon', 'CFBundleExecutable': 'VideoTranscriptHelper', 'CFBundleIdentifier': 'com.videotranscript.companion',
    'CFBundleName': '视频文字稿助手', 'CFBundleDisplayName': '视频文字稿助手', 'CFBundlePackageType': 'APPL',
    'CFBundleShortVersionString': VERSION, 'CFBundleVersion': VERSION, 'NSHighResolutionCapable': True,
    'LSMinimumSystemVersion': '26.0', 'NSPrincipalClass': 'NSApplication'}
(APP/'Contents/Info.plist').write_bytes(plistlib.dumps(info))
subprocess.run(['/usr/bin/codesign', '--force', '--deep', '--sign', '-', str(APP)], check=True)
subprocess.run(['/usr/bin/codesign', '--verify', '--deep', '--strict', str(APP)], check=True)
archive = OUT/f'视频文字稿助手-{VERSION}-macOS-{platform.machine()}.zip'
archive.unlink(missing_ok=True)
subprocess.run(['/usr/bin/ditto', '-c', '-k', '--sequesterRsrc', '--keepParent', str(APP), str(archive)], check=True)
print(f'Built {APP}\nArchive: {archive}')
