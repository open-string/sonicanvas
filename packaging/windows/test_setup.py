"""Exercise the actual distributable setup and its installed Windows application."""
import array
import ctypes
from ctypes import wintypes
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time
import wave
import winreg
from PIL import ImageGrab, ImageStat

sys.stdout.reconfigure(encoding='utf-8',errors='backslashreplace')
sys.stderr.reconfigure(encoding='utf-8',errors='backslashreplace')
setup=Path(sys.argv[1]).resolve();evidence=Path(sys.argv[2]).resolve();evidence.mkdir(parents=True,exist_ok=True)
target=evidence.parent/"安装 test's directory"
cancelled_target=evidence.parent/'cancelled-install'
source=json.loads((Path(__file__).parent/'source.json').read_text(encoding='utf-8-sig'))
user=ctypes.windll.user32
user.FindWindowW.argtypes=[wintypes.LPCWSTR,wintypes.LPCWSTR];user.FindWindowW.restype=wintypes.HWND
user.GetWindowTextW.argtypes=[wintypes.HWND,wintypes.LPWSTR,ctypes.c_int]
user.GetClassNameW.argtypes=[wintypes.HWND,wintypes.LPWSTR,ctypes.c_int]
user.GetWindowThreadProcessId.argtypes=[wintypes.HWND,ctypes.POINTER(wintypes.DWORD)]
user.SendMessageW.argtypes=[wintypes.HWND,wintypes.UINT,wintypes.WPARAM,wintypes.LPARAM]
user.PostMessageW.argtypes=[wintypes.HWND,wintypes.UINT,wintypes.WPARAM,wintypes.LPARAM]
user.PostMessageW.restype=wintypes.BOOL
user.GetDlgItem.argtypes=[wintypes.HWND,ctypes.c_int];user.GetDlgItem.restype=wintypes.HWND
user.GetWindowRect.argtypes=[wintypes.HWND,ctypes.POINTER(wintypes.RECT)]
user.IsWindowVisible.argtypes=[wintypes.HWND]
CALLBACK=ctypes.WINFUNCTYPE(wintypes.BOOL,wintypes.HWND,wintypes.LPARAM)
user.EnumChildWindows.argtypes=[wintypes.HWND,CALLBACK,wintypes.LPARAM]
user.EnumWindows.argtypes=[CALLBACK,wintypes.LPARAM]
def wait(predicate,seconds=30):
    end=time.monotonic()+seconds
    while time.monotonic()<end:
        value=predicate()
        if value:return value
        time.sleep(.15)
    raise AssertionError('Native setup condition timed out')
def label(hwnd):
    value=ctypes.create_unicode_buffer(512);user.GetWindowTextW(hwnd,value,len(value));return value.value
def window_class(hwnd):
    value=ctypes.create_unicode_buffer(128);user.GetClassNameW(hwnd,value,len(value));return value.value
def process_id(hwnd):
    pid=wintypes.DWORD();user.GetWindowThreadProcessId(hwnd,ctypes.byref(pid));return pid.value
def owned_dialog(pid):
    result=[]
    @CALLBACK
    def visit(hwnd,_):
        if process_id(hwnd)==pid and user.IsWindowVisible(hwnd) and window_class(hwnd) in ('#32770','TNewMsgBoxForm'):
            result.append(hwnd)
        return True
    user.EnumWindows(visit,0);return result[0] if result else None
def children(hwnd):
    result=[]
    @CALLBACK
    def visit(child,_):result.append(child);return True
    user.EnumChildWindows(hwnd,visit,0);return result
def screenshot(hwnd,file):
    rect=wintypes.RECT();assert user.GetWindowRect(hwnd,ctypes.byref(rect))
    def capture():return ImageGrab.grab(bbox=(rect.left,rect.top,rect.right,rect.bottom))
    if file=='setup-welcome-zh.png':
        # HWND visibility precedes the first presented client frame on CI.
        # Require both body content and painted button captions. Window/control
        # creation alone can produce a partially white first-frame screenshot.
        def painted():
            frame=capture();client=frame.crop((10,40,frame.width-10,frame.height-70))
            if max(ImageStat.Stat(client).stddev)<=5:return None
            buttons=[x for x in children(hwnd) if user.IsWindowVisible(x) and ('下一步' in label(x) or '取消' in label(x))]
            if len(buttons)!=2:return None
            for button in buttons:
                bounds=wintypes.RECT();assert user.GetWindowRect(button,ctypes.byref(bounds))
                inner=frame.crop((bounds.left-rect.left+6,bounds.top-rect.top+6,bounds.right-rect.left-6,bounds.bottom-rect.top-6))
                if max(ImageStat.Stat(inner).stddev)<=10:return None
            return frame
        frame=wait(painted)
    else:frame=capture()
    frame.save(evidence/file)
def execute(args,timeout=420,env=None):
    print('RUN',args,flush=True)
    return subprocess.run(args,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True,errors='replace',timeout=timeout,env=env)
def installed():
    state=json.loads((target/'current.json').read_text(encoding='utf-8-sig'))
    directory=target/'versions'/state['version']
    manifest=json.loads((directory/'SHA256SUMS.json').read_text(encoding='utf-8-sig'))
    for name,digest in manifest.items():assert hashlib.sha256((directory/name).read_bytes()).hexdigest().lower()==digest.lower(),name
    assert json.loads((directory/'BUILD-INFO.json').read_text(encoding='utf-8-sig'))['sourceCommit']==source['appCommit']
    return directory,state,manifest
result={'passed':False,'driverInstalled':False};wizard=None;core=None;normal_pid=None
try:
    # A visible Chinese welcome page, and actual cancellation before any install.
    wizard=subprocess.Popen([str(setup),'/SP-','/LANG=chinesesimplified','/NORESTART',f'/DIR={cancelled_target}'])
    hwnd=wait(lambda:user.FindWindowW('TWizardForm',None))
    wait(lambda:user.IsWindowVisible(hwnd))
    assert 'Sonicanvas' in label(hwnd)
    setup_pid=process_id(hwnd)
    buttons=children(hwnd)
    assert any('下一步' in label(x) for x in buttons),[label(x) for x in buttons]
    screenshot(hwnd,'setup-welcome-zh.png')
    # BM_CLICK may open a modal confirmation. Queue it so our thread can dismiss
    # that dialog instead of blocking inside SendMessage until it is dismissed.
    cancel=next(x for x in buttons if '取消' in label(x));assert user.PostMessageW(cancel,0xF5,0,0)
    confirm=wait(lambda:owned_dialog(setup_pid))
    # Inno can use TaskDialog custom buttons rather than Win32 IDYES (6).
    # Wait for its controls as the top-level HWND is created before its buttons.
    def confirmation_button():
        for child in children(confirm):
            name=label(child).replace('&','').strip()
            if 'button' in window_class(child).lower() and (name.startswith('是') or name.lower().startswith('yes')):
                return child
    try:yes=wait(confirmation_button)
    except AssertionError:
        screenshot(confirm,'cancel-confirmation-error.png')
        raise AssertionError([(window_class(x),label(x)) for x in children(confirm)])
    assert user.PostMessageW(yes,0xF5,0,0)
    wizard.wait(timeout=30);wizard=None
    assert not cancelled_target.exists();result['nativeChineseWizardAndCancel']=True
    print('PASS native Chinese wizard and cancellation',flush=True)
    data=Path(os.environ['LOCALAPPDATA'])/'Sonicanvas.WindowsPreview'
    data.mkdir(parents=True,exist_ok=True);sentinel=data/'installer-acceptance-preserve.txt'
    assert not sentinel.exists();sentinel.write_text('preserve existing user data')
    args=[str(setup),'/VERYSILENT','/SUPPRESSMSGBOXES','/SP-','/NORESTART',f'/DIR={target}']
    # Also support launching setup from PowerShell 7, whose inherited module
    # path can hide Windows PowerShell 5's Get-FileHash and signature commands.
    inherited=os.environ.copy()
    inherited['PSModulePath']=str(Path(os.environ['ProgramFiles'])/'PowerShell/7/Modules')
    p=execute(args+[f'/LOG={evidence / "install.log"}'],900,env=inherited)
    assert p.returncode in (0,3010),p.stdout
    directory,state,manifest=installed();result['verifiedInstalledFiles']=len(manifest)
    result['install']=True;result['unicodeAndQuotedPath']=True
    result['powerShellModuleIsolation']=True
    if (directory/'PACKAGING-REPORT.json').exists():
        p=execute([sys.executable,str(Path(__file__).resolve().parents[2]/'windows/tests/packaged_runtime.py'),
                   str(directory),str(evidence/'installed-runtime')],120)
        assert p.returncode==0,p.stdout
        result['installedSharedRuntimeAndMidi']=True
    regpath=r'Software\Microsoft\Windows\CurrentVersion\Uninstall\SonicanvasWindowsPreview'
    with winreg.OpenKey(winreg.HKEY_CURRENT_USER,regpath) as key:
        assert Path(winreg.QueryValueEx(key,'InstallLocation')[0]).samefile(target)
        uninstall=winreg.QueryValueEx(key,'UninstallString')[0]
    shortcut=Path(os.environ['APPDATA'])/'Microsoft/Windows/Start Menu/Programs/Sonicanvas Windows Preview.lnk'
    assert shortcut.is_file();result['startMenuAndUninstallRegistration']=True
    shutil.copy2(shortcut,evidence/'start-menu.lnk')
    link_args=f'-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "{target / "Start-Sonicanvas.ps1"}"'
    assert link_args.encode('utf-16-le') in shortcut.read_bytes(),'Shortcut arguments must preserve Unicode'
    app_evidence=evidence/'installed-app'
    p=execute([str(directory/'Sonicanvas.exe'),'--smoke-test',str(app_evidence)],180)
    assert p.returncode==0,p.stdout
    app=json.loads((app_evidence/'result.json').read_text(encoding='utf-8-sig'))
    assert app['passed'] and app['gracefulDaemonExit'] and app['nativeAudioFileDialog'] and app['canvasPluginReplacement']
    with wave.open(str(app_evidence/'recorded.wav')) as wav:
        assert (wav.getnchannels(),wav.getframerate(),wav.getsampwidth())==(2,48000,2)
        samples=array.array('h',wav.readframes(wav.getnframes()));assert samples[::2]==samples[1::2]
        assert max(abs(x) for x in samples)>10000
    result['installedApplicationUiAndWav']=True
    print('PASS installed application UI and WAV',flush=True)
    # Exercise the actual Start menu link and normal user session as well as
    # the isolated UI smoke mode. Only this test's process tree is terminated.
    os.startfile(str(shortcut))
    try:normal=wait(lambda:user.FindWindowW(None,'Sonicanvas · Windows Preview'))
    except AssertionError:
        direct=execute(['powershell.exe','-NoProfile','-ExecutionPolicy','Bypass','-File',str(target/'Start-Sonicanvas.ps1')],30)
        (evidence/'start-menu-error.txt').write_text(direct.stdout,encoding='utf-8')
        debug_env=os.environ.copy();debug_env['SONICANVAS_TEST_LINK']=str(shortcut)
        debug=execute(['powershell.exe','-NoProfile','-Command',"$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:SONICANVAS_TEST_LINK);$s|Select-Object TargetPath,Arguments,WorkingDirectory|ConvertTo-Json"],env=debug_env)
        print(debug.stdout,flush=True)
        raise AssertionError(f'Start menu did not open a window; direct launcher exit {direct.returncode}: {direct.stdout}')
    normal_pid=process_id(normal)
    wait(lambda:(data/'endpoint.json').exists())
    p=execute([str(directory/'sonicanvas-cli.exe'),'status'])
    assert p.returncode==0,p.stdout
    health=json.loads(p.stdout);assert health['ok'] and health['data']['appVersion']==source['version']
    killed=execute(['taskkill','/PID',str(normal_pid),'/T','/F'])
    assert killed.returncode==0,killed.stdout
    normal_pid=None;result['startMenuLaunchAndCli']=True
    (target/'user-added.txt').write_text('preserve me')
    before=(target/'current.json').read_bytes()
    # Discover the registered custom directory without requiring /DIR again.
    p=execute([a for a in args if not a.startswith('/DIR=')]+[f'/LOG={evidence / "reinstall.log"}'])
    assert p.returncode in (0,3010),p.stdout
    installed();assert (target/'current.json').read_bytes()==before
    assert sentinel.read_text()=='preserve existing user data';result['reinstallPreservesState']=True
    result['reinstallDiscoversCustomDirectory']=True
    core=subprocess.Popen([str(directory/'sc-audio-win.exe'),'core'],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE)
    time.sleep(.5)
    p=execute(uninstall)
    assert p.returncode!=0 and 'Quit Sonicanvas from its tray menu before uninstalling' in p.stdout and (target/'.sonicanvas-install').exists(),p.stdout
    core.kill();core.wait(timeout=15);core=None;result['activeApplicationUninstallRefused']=True
    p=execute(uninstall)
    assert p.returncode==0,p.stdout
    assert not (target/'current.json').exists() and not directory.exists()
    assert (target/'user-added.txt').read_text()=='preserve me'
    assert sentinel.read_text()=='preserve existing user data'
    assert not shortcut.exists()
    try:winreg.OpenKey(winreg.HKEY_CURRENT_USER,regpath)
    except FileNotFoundError:pass
    else:raise AssertionError('Uninstall entry remains')
    sentinel.unlink();result['uninstallPreservesUserData']=True;result['passed']=True
    print('PASS setup: native Chinese wizard/cancel, verified install, shortcuts, installed UI/WAV, reinstall, active process refusal and owned uninstall')
except BaseException as e:
    result['error']=repr(e);raise
finally:
    if normal_pid:subprocess.run(['taskkill','/PID',str(normal_pid),'/T','/F'],capture_output=True)
    if core and core.poll() is None:core.kill();core.wait()
    if wizard and wizard.poll() is None:subprocess.run(['taskkill','/PID',str(wizard.pid),'/T','/F'],capture_output=True)
    # Preserve bootstrapper transcripts as well as Inno logs on failure.
    logdir=Path(os.environ['LOCALAPPDATA'])/'Sonicanvas.WindowsPreview/logs'
    for log in logdir.glob('install-*.log'):
        shutil.copy2(log,evidence/log.name)
    for log in logdir.glob('shell-*.log'):
        shutil.copy2(log,evidence/log.name)
    (evidence/'result.json').write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding='utf-8')
