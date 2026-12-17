#![windows_subsystem = "windows"]

use std::env;
use std::ffi::{c_void, OsString};
use std::fs::{self, File};
use std::io::{Cursor, Read, Seek, SeekFrom};
use std::path::PathBuf;
use std::process::Command;
use std::ptr::null_mut;
use std::sync::atomic::{AtomicIsize, AtomicU32, Ordering};
use std::thread;
use std::time::{Duration, Instant};

// ---------------------------------------------------------------- Win32 FFI
#[repr(C)]
struct RECT { left: i32, top: i32, right: i32, bottom: i32 }
#[repr(C)]
struct POINT { x: i32, y: i32 }
#[repr(C)]
struct MSG {
    hwnd: *mut c_void,
    message: u32,
    w_param: usize,
    l_param: isize,
    time: u32,
    pt: POINT,
    l_private: u32,
}
#[repr(C)]
struct PAINTSTRUCT {
    hdc: *mut c_void,
    f_erase: i32,
    rc_paint: RECT,
    f_restore: i32,
    f_inc_update: i32,
    rgb_reserved: [u8; 32],
}
type WndProc = extern "system" fn(*mut c_void, u32, usize, isize) -> isize;
#[repr(C)]
struct WNDCLASSW {
    style: u32,
    lpfn_wnd_proc: Option<WndProc>,
    cb_cls_extra: i32,
    cb_wnd_extra: i32,
    h_instance: *mut c_void,
    h_icon: *mut c_void,
    h_cursor: *mut c_void,
    hbr_background: *mut c_void,
    lpsz_menu_name: *const u16,
    lpsz_class_name: *const u16,
}

#[link(name = "user32")]
extern "system" {
    fn RegisterClassW(lp: *const WNDCLASSW) -> u16;
    fn CreateWindowExW(ex: u32, cls: *const u16, name: *const u16, style: u32,
        x: i32, y: i32, w: i32, h: i32, parent: *mut c_void, menu: *mut c_void,
        inst: *mut c_void, param: *mut c_void) -> *mut c_void;
    fn SetWindowPos(hwnd: *mut c_void, after: *mut c_void, x: i32, y: i32,
        cx: i32, cy: i32, flags: u32) -> i32;
    fn ShowWindow(hwnd: *mut c_void, cmd: i32) -> i32;
    fn UpdateWindow(hwnd: *mut c_void) -> i32;
    fn GetMessageW(msg: *mut MSG, hwnd: *mut c_void, min: u32, max: u32) -> i32;
    fn TranslateMessage(msg: *const MSG) -> i32;
    fn DispatchMessageW(msg: *const MSG) -> isize;
    fn PostQuitMessage(code: i32);
    fn DefWindowProcW(hwnd: *mut c_void, msg: u32, wp: usize, lp: isize) -> isize;
    fn InvalidateRect(hwnd: *mut c_void, rect: *const c_void, erase: i32) -> i32;
    fn BeginPaint(hwnd: *mut c_void, ps: *mut PAINTSTRUCT) -> *mut c_void;
    fn EndPaint(hwnd: *mut c_void, ps: *const PAINTSTRUCT) -> i32;
    fn FillRect(hdc: *mut c_void, rect: *const RECT, brush: *mut c_void) -> i32;
    fn SetTextColor(hdc: *mut c_void, color: u32) -> u32;
    fn SetBkMode(hdc: *mut c_void, mode: i32) -> i32;
    fn DrawTextW(hdc: *mut c_void, text: *const u16, count: i32, rect: *mut RECT, fmt: u32) -> i32;
    fn GetClientRect(hwnd: *mut c_void, rect: *mut RECT) -> i32;
    fn GetSystemMetrics(index: i32) -> i32;
    fn GetModuleHandleW(name: *const u16) -> *mut c_void;
    fn PostMessageW(hwnd: *mut c_void, msg: u32, wp: usize, lp: isize) -> i32;
    fn FindWindowW(cls: *const u16, name: *const u16) -> *mut c_void;
    fn MessageBoxW(hwnd: *mut c_void, text: *const u16, cap: *const u16, typ: u32) -> i32;
}

#[link(name = "gdi32")]
extern "system" {
    fn CreateSolidBrush(color: u32) -> *mut c_void;
    fn DeleteObject(obj: *mut c_void) -> i32;
    fn SelectObject(hdc: *mut c_void, obj: *mut c_void) -> *mut c_void;
    fn CreateFontW(h: i32, w: i32, esc: i32, orient: i32, weight: i32,
        italic: u32, underline: u32, strike: u32, charset: u32,
        out_prec: u32, clip_prec: u32, quality: u32, pitch: u32,
        face: *const u16) -> *mut c_void;
}

// ---------------------------------------------------------------- constants
const WM_DESTROY: u32 = 0x0002;
const WM_PAINT: u32 = 0x000F;
const WM_CLOSE: u32 = 0x0010;
const WM_APP_PROGRESS: u32 = 0x8001;
const WM_APP_STATUS: u32 = 0x8002;
const WS_POPUP: u32 = 0x8000_0000;
const SWP_NOZORDER: u32 = 0x0004;
const SW_SHOW: i32 = 5;
const DT_CENTER: u32 = 0x0001;
const DT_VCENTER: u32 = 0x0004;
const DT_SINGLELINE: u32 = 0x0020;
const FW_NORMAL: i32 = 400;
const FW_BOLD: i32 = 700;
const GB2312_CHARSET: u32 = 134;
const CLEARTYPE_QUALITY: u32 = 5;
const MB_ICONERROR: u32 = 0x0010;

const MARKER: &[u8; 16] = b"KDS-LAUNCH-2026\0";
const MAGIC: &[u8; 8] = b"KDSEND01";
const FOOTER_LEN: u64 = 72;

static PROGRESS: AtomicU32 = AtomicU32::new(0);
static STATUS: AtomicU32 = AtomicU32::new(0);
static SPLASH: AtomicIsize = AtomicIsize::new(0);

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn status_text() -> &'static str {
    match STATUS.load(Ordering::Relaxed) {
        1 => "首次启动 · 正在解压组件",
        2 => "准备就绪 · 即将开始播放",
        _ => "正在检查缓存",
    }
}

fn post_progress(value: u32) {
    let hwnd = SPLASH.load(Ordering::Relaxed) as *mut c_void;
    if !hwnd.is_null() {
        unsafe { PostMessageW(hwnd, WM_APP_PROGRESS, value as usize, 0); }
    }
}

fn post_status(value: u32) {
    let hwnd = SPLASH.load(Ordering::Relaxed) as *mut c_void;
    if !hwnd.is_null() {
        unsafe { PostMessageW(hwnd, WM_APP_STATUS, value as usize, 0); }
    }
}

// ---------------------------------------------------------------- window proc
extern "system" fn wnd_proc(hwnd: *mut c_void, msg: u32, wp: usize, lp: isize) -> isize {
    unsafe {
        match msg {
            WM_PAINT => {
                let mut ps: PAINTSTRUCT = std::mem::zeroed();
                let hdc = BeginPaint(hwnd, &mut ps);
                let mut rc: RECT = std::mem::zeroed();
                GetClientRect(hwnd, &mut rc);

                // background
                let brush = CreateSolidBrush(0x101010); // COLORREF BBGGRR
                FillRect(hdc, &rc, brush);
                DeleteObject(brush);

                // title
                let face = wide("Microsoft YaHei");
                let font = CreateFontW(-38, 0, 0, 0, FW_BOLD, 0, 0, 0,
                    GB2312_CHARSET, 0, 0, CLEARTYPE_QUALITY, 0, face.as_ptr());
                let old = SelectObject(hdc, font);
                SetTextColor(hdc, 0xFFFFFF);
                SetBkMode(hdc, 1); // TRANSPARENT
                let mut r = RECT { left: 0, top: 48, right: rc.right, bottom: 104 };
                let title = wide("看电视");
                DrawTextW(hdc, title.as_ptr(), -1, &mut r,
                    DT_CENTER | DT_VCENTER | DT_SINGLELINE);
                SelectObject(hdc, old);
                DeleteObject(font);

                // subtitle
                let font2 = CreateFontW(-16, 0, 0, 0, FW_NORMAL, 0, 0, 0,
                    GB2312_CHARSET, 0, 0, CLEARTYPE_QUALITY, 0, face.as_ptr());
                let old2 = SelectObject(hdc, font2);
                SetTextColor(hdc, 0x8A8A8A);
                let mut r2 = RECT { left: 0, top: 106, right: rc.right, bottom: 132 };
                let sub = wide("KAN  DIAN  SHI");
                DrawTextW(hdc, sub.as_ptr(), -1, &mut r2,
                    DT_CENTER | DT_VCENTER | DT_SINGLELINE);

                // progress track
                let left = 56;
                let right = rc.right - 56;
                let top = 166;
                let bottom = 174;
                let track = RECT { left, top, right, bottom };
                let b2 = CreateSolidBrush(0x2E2E2E);
                FillRect(hdc, &track, b2);
                DeleteObject(b2);
                let pct = PROGRESS.load(Ordering::Relaxed).min(100);
                let fill = left + ((right - left) * pct as i32 / 100);
                if fill > left {
                    let fr = RECT { left, top, right: fill, bottom };
                    let b3 = CreateSolidBrush(0x60BE2D); // #2DBE60
                    FillRect(hdc, &fr, b3);
                    DeleteObject(b3);
                }

                // status
                SetTextColor(hdc, 0xB8B8B8);
                let mut r3 = RECT { left: 0, top: 190, right: rc.right, bottom: 222 };
                let st = wide(status_text());
                DrawTextW(hdc, st.as_ptr(), -1, &mut r3,
                    DT_CENTER | DT_VCENTER | DT_SINGLELINE);
                SelectObject(hdc, old2);
                DeleteObject(font2);

                EndPaint(hwnd, &ps);
                0
            }
            WM_APP_PROGRESS => {
                PROGRESS.store(wp as u32, Ordering::Relaxed);
                InvalidateRect(hwnd, null_mut(), 1);
                0
            }
            WM_APP_STATUS => {
                STATUS.store(wp as u32, Ordering::Relaxed);
                InvalidateRect(hwnd, null_mut(), 1);
                0
            }
            WM_DESTROY => {
                PostQuitMessage(0);
                0
            }
            _ => DefWindowProcW(hwnd, msg, wp, lp),
        }
    }
}

// ---------------------------------------------------------------- payload
struct Payload { tag: String, offset: u64, len: u64 }

fn read_payload(exe: &std::path::Path) -> Result<Payload, String> {
    let mut f = File::open(exe).map_err(|e| e.to_string())?;
    let size = f.metadata().map_err(|e| e.to_string())?.len();
    if size <= FOOTER_LEN { return Err("启动器数据不完整".into()); }
    f.seek(SeekFrom::End(-(FOOTER_LEN as i64))).map_err(|e| e.to_string())?;
    let mut foot = [0u8; 72];
    f.read_exact(&mut foot).map_err(|e| e.to_string())?;
    if &foot[0..16] != MARKER { return Err("启动器标记不匹配".into()); }
    let mut tag_bytes = foot[16..48].to_vec();
    while tag_bytes.last() == Some(&0) { tag_bytes.pop(); }
    let tag = String::from_utf8_lossy(&tag_bytes).to_string();
    let offset = u64::from_le_bytes(foot[48..56].try_into().unwrap());
    let len = u64::from_le_bytes(foot[56..64].try_into().unwrap());
    if &foot[64..72] != MAGIC { return Err("启动器数据校验失败".into()); }
    if offset + len > size { return Err("启动器数据越界".into()); }
    Ok(Payload { tag, offset, len })
}

fn extract(payload: &Payload, exe: &std::path::Path, cache: &std::path::Path) -> Result<(), String> {
    let mut f = File::open(exe).map_err(|e| e.to_string())?;
    f.seek(SeekFrom::Start(payload.offset)).map_err(|e| e.to_string())?;
    let mut buf = vec![0u8; payload.len as usize];
    f.read_exact(&mut buf).map_err(|e| e.to_string())?;

    let mut archive = zip::ZipArchive::new(Cursor::new(buf)).map_err(|e| e.to_string())?;
    let total = archive.len();
    for i in 0..total {
        let mut entry = archive.by_index(i).map_err(|e| e.to_string())?;
        let name = entry.name().replace('\\', "/");
        if name.starts_with('/') || name.split('/').any(|p| p == "..") { continue; }
        let out = cache.join(&name);
        if entry.is_dir() {
            fs::create_dir_all(&out).map_err(|e| e.to_string())?;
            continue;
        }
        if let Some(parent) = out.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let mut dst = File::create(&out).map_err(|e| e.to_string())?;
        std::io::copy(&mut entry, &mut dst).map_err(|e| e.to_string())?;
        post_progress(((i + 1) * 80 / total + 5) as u32);
    }
    Ok(())
}

fn show_error(msg: &str) {
    let t = wide(msg);
    let c = wide("看电视 · 启动失败");
    unsafe { MessageBoxW(null_mut(), t.as_ptr(), c.as_ptr(), MB_ICONERROR); }
}

// ---------------------------------------------------------------- launch / prepare
fn launch_app(app: &std::path::Path, cache: &std::path::Path) -> Result<(), String> {
    let mut cmd = Command::new(app);
    cmd.current_dir(cache);
    cmd.env("KD_LAUNCHER", "1");
    cmd.spawn().map(|_| ()).map_err(|e| format!("无法启动播放器：{}", e))
}

/// 同步判断缓存：命中时调用方直接启动应用，不必创建启动画面。
fn prepare() -> Result<(Payload, PathBuf, PathBuf, PathBuf, PathBuf, bool), String> {
    let exe = env::current_exe().map_err(|_| "无法确定程序位置".to_string())?;
    let payload = read_payload(&exe)?;
    let base = env::var_os("LOCALAPPDATA")
        .or_else(|| env::var_os("TEMP"))
        .unwrap_or_else(|| OsString::from("C:\\Windows\\Temp"));
    let cache: PathBuf = PathBuf::from(base).join("KanDianShi").join("app").join(&payload.tag);
    let ready = cache.join(".kd-ready");
    let app = cache.join("看电视.exe");
    let cached = fs::read_to_string(&ready)
        .map(|m| m.trim() == payload.tag && app.exists())
        .unwrap_or(false);
    Ok((payload, exe, cache, ready, app, cached))
}

// ---------------------------------------------------------------- worker (仅缓存未命中时运行)
fn worker(payload: Payload, exe: PathBuf, cache: PathBuf, ready: PathBuf, app: PathBuf) {
    post_status(1);
    post_progress(5);
    if cache.exists() { let _ = fs::remove_dir_all(&cache); }
    if let Err(e) = fs::create_dir_all(&cache) { show_error(&e.to_string()); return; }
    if let Err(e) = extract(&payload, &exe, &cache) { show_error(&e.to_string()); return; }
    if let Err(e) = fs::write(&ready, &payload.tag) { show_error(&e.to_string()); return; }

    post_status(2);
    post_progress(100);
    if let Err(e) = launch_app(&app, &cache) { show_error(&e); return; }

    // 应用窗口出现后关闭启动画面
    let title = wide("看电视");
    let deadline = Instant::now() + Duration::from_secs(25);
    while Instant::now() < deadline {
        if !unsafe { FindWindowW(null_mut(), title.as_ptr()) }.is_null() { break; }
        thread::sleep(Duration::from_millis(100));
    }
    thread::sleep(Duration::from_millis(250));
    let hwnd = SPLASH.load(Ordering::Relaxed) as *mut c_void;
    if !hwnd.is_null() {
        unsafe { PostMessageW(hwnd, WM_CLOSE, 0, 0); }
    }
}

fn main() {
    // 先判断缓存：命中则直接启动应用，完全不显示启动/解压动画
    let (payload, exe, cache, ready, app, cached) = match prepare() {
        Ok(v) => v,
        Err(e) => { show_error(&e); return; }
    };
    if cached {
        if let Err(e) = launch_app(&app, &cache) { show_error(&e); }
        return;
    }

    // 缓存未命中：显示原生启动画面并在后台解压
    // Keep the splash responsive by running the main message loop here.
    let name = wide("KDSplashWindowClass");
    let cls_name = wide("KDSplashWindowClass");
    let inst = unsafe { GetModuleHandleW(null_mut()) };
    let wc = WNDCLASSW {
        style: 0x0001 | 0x0002, // CS_HREDRAW | CS_VREDRAW
        lpfn_wnd_proc: Some(wnd_proc),
        cb_cls_extra: 0,
        cb_wnd_extra: 0,
        h_instance: inst,
        h_icon: null_mut(),
        h_cursor: null_mut(),
        hbr_background: null_mut(),
        lpsz_menu_name: null_mut(),
        lpsz_class_name: cls_name.as_ptr(),
    };
    unsafe { RegisterClassW(&wc); }

    let hwnd = unsafe {
        CreateWindowExW(0, name.as_ptr(), wide("KDS-SPLASH").as_ptr(), WS_POPUP,
            0, 0, 480, 260, null_mut(), null_mut(), inst, null_mut())
    };
    if hwnd.is_null() { show_error("无法创建启动画面"); return; }
    SPLASH.store(hwnd as isize, Ordering::Relaxed);

    let (sw, sh) = unsafe { (GetSystemMetrics(0), GetSystemMetrics(1)) };
    unsafe {
        SetWindowPos(hwnd, null_mut(), (sw - 480) / 2, (sh - 260) / 2,
            480, 260, SWP_NOZORDER);
        ShowWindow(hwnd, SW_SHOW);
        UpdateWindow(hwnd);
    }

    thread::spawn(move || worker(payload, exe, cache, ready, app));

    let mut msg: MSG = unsafe { std::mem::zeroed() };
    while unsafe { GetMessageW(&mut msg, null_mut(), 0, 0) } > 0 {
        unsafe { TranslateMessage(&msg); DispatchMessageW(&msg); }
    }
}
