"""Build a self-contained Windows x64 preview folder and auditable ZIP."""
import argparse
import hashlib
import json
from pathlib import Path
import platform
import shutil
import subprocess
import zipfile

p = argparse.ArgumentParser(description=__doc__)
p.add_argument('--dotnet', default='dotnet')
p.add_argument('--native', required=True)
p.add_argument('--driver-package', help='Matching test-signed driver folder from the same source commit')
p.add_argument('--without-midi-service', action='store_true', help='Skip the virtual MIDI system service (needs the Windows SDK for CsWinRT projections)')
p.add_argument('--framework-dependent', action='store_true', help='Publish against the installed .NET 10 Desktop Runtime instead of bundling it (~145MB smaller; the machine must provide the runtime, like the WebView2 Evergreen assumption)')
p.add_argument('--out', default='build/windows-preview')
a = p.parse_args()
root = Path(__file__).resolve().parents[2]
base = (root / a.out).resolve()
folder = base / 'sonicanvas-windows-x64'
native = Path(a.native).resolve()
assert native.is_file(), native
# Refuse an arbitrary output-directory overwrite. Only our marked build folder
# can be reconstructed. Logs/config/recordings never belong to this folder.
marker = folder / '.sonicanvas-package'
if folder.exists():
    if not marker.is_file():
        raise SystemExit(f'Refusing unmarked existing output: {folder}')
    shutil.rmtree(folder)
folder.mkdir(parents=True)
marker.write_text('generated preview build\n')
runtime_args = (['--self-contained', 'false'] if a.framework_dependent
                else ['-r', 'win-x64', '--self-contained', 'true'])
for project in ['control', 'shell', 'cli']:
    subprocess.run([a.dotnet, 'publish', str(root / 'windows' / project), '-c', 'Release', *runtime_args,
                    '-o', str(folder), '-p:DebugType=None', '-v:q'], check=True)
if not a.without_midi_service:
    subprocess.run(['python', str(root / 'windows/scripts/prepare-midi-sdk.py')], check=True)
    subprocess.run([a.dotnet, 'publish', str(root / 'windows/midi-service'), '-c', 'Release', '-r', 'win-x64',
                    '--self-contained', 'true', '-o', str(folder / 'midi-service'), '-p:DebugType=None', '-v:q'], check=True)
# SDK debug symbols are build-only, not a runtime dependency.
for pdb in (folder / 'midi-service').rglob('*.pdb') if (folder / 'midi-service').is_dir() else []: pdb.unlink()
shutil.copy2(native, folder / 'sc-audio-win.exe')
setup = native.with_name('sc-driver-setup.exe')
assert setup.is_file(), setup
shutil.copy2(setup, folder / setup.name)
# MinGW/GCC static binaries ship with a full symbol table; stripping the
# packaged copies roughly halves them without affecting crash diagnostics,
# which go through Windows Error Reporting rather than embedded symbols.
strip = shutil.which('strip')
if strip:
    for exe in ['sc-audio-win.exe', setup.name]:
        subprocess.run([strip, str(folder / exe)], check=True)
driver_info = None
if a.driver_package:
    driver = Path(a.driver_package).resolve()
    driver_info = json.loads((driver / 'DRIVER-BUILD-INFO.json').read_text(encoding='utf-8-sig'))
    assert driver_info['sourceCommit'] == subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=root, text=True).strip(), 'Driver and app source commits differ'
    for name in ['SonicanvasAudio.sys', 'SonicanvasAudio.inf', 'SonicanvasAudio.cat', 'SonicanvasDriverTest.cer']:
        assert (driver / name).is_file(), name
    hashes = json.loads((driver / 'SHA256SUMS.json').read_text(encoding='utf-8-sig'))
    for name, digest in hashes.items():
        assert Path(name).name == name and hashlib.sha256((driver / name).read_bytes()).hexdigest() == digest, name
    shutil.copytree(driver, folder / 'driver')
test_dir = folder / 'tests'
test_dir.mkdir()
shutil.copy2(root / 'windows/tests/validate_cable.py', test_dir / 'validate_cable.py')
shutil.copy2(root / 'windows/tests/compatibility_acceptance.py', test_dir / 'compatibility_acceptance.py')
shutil.copytree(root / 'web', folder / 'web')
shutil.copytree(root / 'windows/installer', folder / 'installer')
shutil.copy2(root / 'windows/WINDOWS-TEST-GUIDE.md', folder / 'WINDOWS-TEST-GUIDE.md')
shutil.copy2(root / 'windows/WINDOWS-TEST-GUIDE.md', folder / 'WINDOWS-TEST-GUIDE.txt')
shutil.copy2(root / 'LICENSE', folder / 'LICENSE.txt')
notices = folder / 'licenses'
notices.mkdir()
shutil.copy2(root / 'windows/vendor/nlohmann/LICENSE.MIT', notices / 'nlohmann-json-MIT.txt')
shutil.copy2(root / 'windows/vendor/vst3/pluginterfaces/LICENSE.txt', notices / 'VST3-MIT.txt')
for dependency in ['lv2', 'serd']:
    shutil.copytree(root / 'windows/vendor' / dependency / 'LICENSES', notices / dependency)
    shutil.copy2(root / 'windows/vendor' / dependency / 'COPYING', notices / (dependency + '-COPYING.txt'))
for license_file in (root / 'windows/vendor/notices').glob('*.txt'):
    shutil.copy2(license_file, notices / license_file.name)
nuget = subprocess.check_output([a.dotnet, 'nuget', 'locals', 'global-packages', '--list'], text=True).strip().split(': ', 1)[-1]
packages = Path(nuget)
for name, version in [('microsoft.web.webview2', '1.0.4191.47'), ('microsoft.windows.cswinrt', '2.2.0'), ('microsoft.netcore.app.runtime.win-x64', '10.0.12'),
                      ('microsoft.aspnetcore.app.runtime.win-x64', '10.0.12'), ('microsoft.windowsdesktop.app.runtime.win-x64', '10.0.12')]:
    directory = packages / name / version
    assert directory.is_dir(), directory
    found = False
    for file in directory.iterdir():
        if file.is_file() and any(word in file.name.lower() for word in ['license', 'notice']):
            shutil.copy2(file, notices / (name + '-' + file.name)); found = True
    if not found:
        raise SystemExit(f'Missing distribution license: {directory}')
info = {
    'version': '1.1.0-windows-preview.6', 'architecture': 'x64', 'minimumWindowsBuild': 19045,
    'sourceCommit': subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=root, text=True).strip(),
    'sourceDirty': bool(subprocess.check_output(['git', 'status', '--porcelain', '--untracked-files=normal'], cwd=root, text=True).strip()),
    'buildHost': platform.system(), 'dotnetSdk': subprocess.check_output([a.dotnet, '--version'], text=True).strip(),
    'nativeBuild': 'Windows host build' if platform.system() == 'Windows' else 'LLVM-MinGW cross build',
    'selfContained': not a.framework_dependent,
    'windowsHardwareValidated': False, 'installableVirtualDriverIncluded': bool(driver_info),
    'driverSigning': driver_info['signing'] if driver_info else None,
    'driverAutomaticallyInstalled': False,
    'externalCableDependency': False,
    'validationNote': 'See CI logs and WINDOWS-TEST-GUIDE.md; compilation and offline tests do not verify WASAPI devices or the desktop UI.',
}
(folder / 'BUILD-INFO.json').write_text(json.dumps(info, indent=2) + '\n', encoding='utf-8')
required = ['Sonicanvas.exe', 'Sonicanvas.dll', 'sonicanvasd.exe', 'sonicanvasd.dll', 'sc-audio-win.exe', 'sc-driver-setup.exe', 'sonicanvas-cli.exe',
            'WebView2Loader.dll', 'web/index.html']
required += ['coreclr.dll', 'hostfxr.dll', 'System.Windows.Forms.dll', 'Microsoft.AspNetCore.dll'] if not a.framework_dependent else ['sonicanvasd.deps.json']
for relative in required:
    assert (folder / relative).is_file(), f'Missing package file: {relative}'
for config in ['Sonicanvas.runtimeconfig.json', 'sonicanvasd.runtimeconfig.json']:
    options = json.loads((folder / config).read_text())['runtimeOptions']
    if a.framework_dependent:
        assert options.get('frameworks') and 'includedFrameworks' not in options, config
    else:
        assert options.get('includedFrameworks') and 'frameworks' not in options, config
manifest = {}
for file in sorted(folder.rglob('*')):
    if file.is_file():
        manifest[file.relative_to(folder).as_posix()] = hashlib.sha256(file.read_bytes()).hexdigest()
(folder / 'SHA256SUMS.json').write_text(json.dumps(manifest, indent=2) + '\n')
archive = base / ('sonicanvas-windows-preview.6-x64-fxd.zip' if a.framework_dependent else 'sonicanvas-windows-preview.6-x64.zip')
with zipfile.ZipFile(archive, 'w', zipfile.ZIP_DEFLATED, compresslevel=6) as z:
    for file in sorted(folder.rglob('*')):
        if file.is_file():
            z.write(file, folder.name + '/' + file.relative_to(folder).as_posix())
with zipfile.ZipFile(archive) as z:
    assert z.testzip() is None
    for name, digest in manifest.items():
        assert hashlib.sha256(z.read(folder.name + '/' + name)).hexdigest() == digest, name
checksum = hashlib.sha256(archive.read_bytes()).hexdigest()
(archive.with_suffix('.zip.sha256')).write_text(f'{checksum}  {archive.name}\n')
print(json.dumps({'zip': str(archive), 'bytes': archive.stat().st_size, 'sha256': checksum,
                  'filesVerified': len(manifest), 'build': info}, indent=2))
