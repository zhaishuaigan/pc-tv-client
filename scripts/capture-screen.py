import ctypes, struct, sys, time

delay = float(sys.argv[2]) if len(sys.argv) > 2 else 0.0
if delay:
    time.sleep(delay)

u = ctypes.windll.user32
g = ctypes.windll.gdi32
w, h = u.GetSystemMetrics(0), u.GetSystemMetrics(1)
hdc = u.GetDC(0)
mem = g.CreateCompatibleDC(hdc)
bmp = g.CreateCompatibleBitmap(hdc, w, h)
g.SelectObject(mem, bmp)
g.BitBlt(mem, 0, 0, w, h, hdc, 0, 0, 0x00CC0020)

class BITMAPINFOHEADER(ctypes.Structure):
    _fields_ = [('biSize', ctypes.c_uint32), ('biWidth', ctypes.c_int32),
                ('biHeight', ctypes.c_int32), ('biPlanes', ctypes.c_uint16),
                ('biBitCount', ctypes.c_uint16), ('biCompression', ctypes.c_uint32),
                ('biSizeImage', ctypes.c_uint32), ('biXPelsPerMeter', ctypes.c_int32),
                ('biYPelsPerMeter', ctypes.c_int32), ('biClrUsed', ctypes.c_uint32),
                ('biClrImportant', ctypes.c_uint32)]

bi = BITMAPINFOHEADER()
bi.biSize = ctypes.sizeof(BITMAPINFOHEADER)
bi.biWidth = w
bi.biHeight = -h
bi.biPlanes = 1
bi.biBitCount = 24
bi.biCompression = 0
stride = ((w * 3 + 3) // 4) * 4
bi.biSizeImage = stride * h
buf = ctypes.create_string_buffer(bi.biSizeImage)
g.GetDIBits(mem, bmp, 0, h, buf, ctypes.byref(bi), 0)

header = b'BM' + struct.pack('<IHHI', 14 + 40 + bi.biSizeImage, 0, 0, 54)
header += struct.pack('<IiiHHIIiiII', 40, w, -h, 1, 24, 0, bi.biSizeImage, 0, 0, 0, 0)
with open(sys.argv[1], 'wb') as f:
    f.write(header + buf.raw)
print('saved', sys.argv[1], w, h)
g.DeleteObject(bmp)
g.DeleteDC(mem)
u.ReleaseDC(0, hdc)
