"""PolicyConfig COM 探针：读取/设置三角色默认端点，验证 Win11 26200 的级联行为。
用法: python policyconfig_probe.py get <flow>   /   set <endpointId> <role> <flow>"""
import ctypes, sys

class GUID(ctypes.Structure):
    _fields_ = [('d1', ctypes.c_ulong), ('d2', ctypes.c_ushort),
                ('d3', ctypes.c_ushort), ('d4', ctypes.c_ubyte * 8)]

def guid(d1, d2, d3, hexstr):
    g = GUID()
    g.d1, g.d2, g.d3 = d1, d2, d3
    for i in range(8):
        g.d4[i] = int(hexstr[i*2:i*2+2], 16)
    return g

CLSID_PolicyConfig = guid(0x870af99c, 0x171d, 0x4f9e, 'af0de63df40c2bc9')
IID_PolicyConfig   = guid(0xf8679f50, 0x850a, 0x41cf, '9c72430f290290c8')
CLSID_MMDevice     = guid(0xbcde0395, 0xe52f, 0x467c, '8e3dc4579291692e')
IID_MMDeviceEnum   = guid(0xa95664d2, 0x9614, 0x4f35, 'a746de8db63617e6')
IID_IMMDevice      = guid(0xd666063f, 0x1587, 0x4e43, '81f1b948e807363f')

E_RENDER, E_CAPTURE = 0, 1
E_CONSOLE, E_MULTIMEDIA, E_COMMUNICATIONS = 0, 1, 2

ole32 = ctypes.oledll.ole32
ole32.CoInitializeEx(None, 0x2)  # APARTMENTTHREADED

def make(clsid, iid):
    p = ctypes.c_void_p()
    hr = ole32.CoCreateInstance(ctypes.byref(clsid), None, 1, ctypes.byref(iid), ctypes.byref(p))
    if hr != 0:
        raise OSError(f"CoCreateInstance 0x{hr:08x}")
    return p

def vtbl_func(p, slot, restype, *args):
    vt = ctypes.cast(p, ctypes.POINTER(ctypes.c_void_p))[0]
    fn = ctypes.cast(vt, ctypes.POINTER(ctypes.c_void_p))[slot]
    proto = ctypes.WINFUNCTYPE(restype, ctypes.c_void_p, *args)
    return proto(fn)

def endpoint_id(enumerator, flow, role):
    out = ctypes.c_void_p()
    fn = vtbl_func(enumerator, 4, ctypes.HRESULT, ctypes.c_int, ctypes.c_int, ctypes.POINTER(ctypes.c_void_p))  # GetDefaultAudioEndpoint
    hr = fn(enumerator, flow, role, ctypes.byref(out))
    if hr != 0:
        return f"<0x{hr & 0xffffffff:08x}>"
    # IMMDevice::GetId = slot 5 (0 QI,1 AddRef,2 Release,3 Activate,4 OpenPropertyStore,5 GetId)
    gid = vtbl_func(out, 5, ctypes.HRESULT, ctypes.POINTER(ctypes.c_wchar_p))
    s = ctypes.c_wchar_p()
    hr = gid(out, ctypes.byref(s))
    if hr != 0:
        return f"<GetId 0x{hr & 0xffffffff:08x}>"
    val = s.value
    ole32.CoTaskMemFree(s)
    return val

cfg = make(CLSID_PolicyConfig, IID_PolicyConfig)
enum = make(CLSID_MMDevice, IID_MMDeviceEnum)

if sys.argv[1] == 'get':
    flow = E_RENDER if sys.argv[2] == 'render' else E_CAPTURE
    names = ['console', 'multimedia', 'communications']
    for role, name in enumerate(names):
        print(f"{name:>15}: {endpoint_id(enum, flow, role)}")
elif sys.argv[1] == 'set':
    target, role, flow = sys.argv[2], int(sys.argv[3]), (E_RENDER if sys.argv[4] == 'render' else E_CAPTURE)
    print('before:', [endpoint_id(enum, flow, r) for r in range(3)])
    fn = vtbl_func(cfg, 13, ctypes.HRESULT, ctypes.c_wchar_p, ctypes.c_int)  # SetDefaultEndpoint
    hr = fn(cfg, target, role)
    print(f"SetDefaultEndpoint hr=0x{hr & 0xffffffff:08x}")
    print('after :', [endpoint_id(enum, flow, r) for r in range(3)])
