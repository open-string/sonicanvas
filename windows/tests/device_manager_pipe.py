"""Exercise the actual privileged pipe parser with forbidden requests and disconnects."""
import ctypes
from ctypes import wintypes
import json
from pathlib import Path
import struct
import subprocess
import sys
import time

kernel = ctypes.WinDLL('kernel32', use_last_error=True)
kernel.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
kernel.CreateFileW.restype = wintypes.HANDLE
kernel.ReadFile.argtypes = [wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD), ctypes.c_void_p]
kernel.WriteFile.argtypes = kernel.ReadFile.argtypes
kernel.CloseHandle.argtypes = [wintypes.HANDLE]
helper = str(Path(sys.argv[1]).resolve())
pipe_name = r'\\.\pipe\Sonicanvas.DeviceManager.v1'
def connect():
    end = time.monotonic()+10
    while time.monotonic()<end:
        handle=kernel.CreateFileW(pipe_name, 3, 0, None, 3, 0, None)
        if handle not in (None, ctypes.c_void_p(-1).value): return handle
        time.sleep(.05)
    raise OSError(ctypes.get_last_error(), 'connect pipe')
def write(handle, data):
    count=wintypes.DWORD()
    assert kernel.WriteFile(handle,data,len(data),ctypes.byref(count),None) and count.value==len(data)
def read(handle, size):
    result=b''
    while len(result)<size:
        buffer=ctypes.create_string_buffer(size-len(result));count=wintypes.DWORD()
        assert kernel.ReadFile(handle,buffer,len(buffer),ctypes.byref(count),None) and count.value
        result+=buffer.raw[:count.value]
    return result
def request(value):
    handle=connect()
    try:
        data=json.dumps(value).encode();write(handle,struct.pack('<I',len(data))+data)
        size=struct.unpack('<I',read(handle,4))[0];assert size<=65536
        response=json.loads(read(handle,size));write(handle,b'\1');return response
    finally: kernel.CloseHandle(handle)
for value in ({'action':'run','command':'cmd.exe'}, {'action':'repair','inf':r'C:\evil.inf'},
              {'action':'create','name':'X','channels':999}, {'action':'remove','instance':123}):
    assert request(value)['ok'] is False
# An oversized or disconnected sender must not kill the service or allocate an
# unbounded buffer. A fresh valid request must still complete.
for payload in (struct.pack('<I',0xffffffff),struct.pack('<I',200)+b'partial'):
    handle=connect();write(handle,payload);kernel.CloseHandle(handle)
    assert request({'action':'list'})['ok'] is True
reply=subprocess.run([helper,'broker'],input='{"action":"list"}\n',capture_output=True,text=True,timeout=15)
assert reply.returncode==0 and isinstance(json.loads(reply.stdout),list),reply
print('PASS actual service RPC: invalid actions/paths/types, oversized messages, abandoned clients, verified client connection')
