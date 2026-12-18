"""Native X11 window capture (MIT-SHM + Composite) and guarded XTest clicks.

`Screen(xid, clicking)` is a context manager.  xid == 0 means the root window.
  geometry() -> (global_x, global_y, width, height)
  capture((x, y, w, h)) -> independent HxWx3 uint8 BGR numpy array (window-local)
  check() -> raises RuntimeError (message contains "intervention") if the user
             intentionally moved the pointer (more than 3 px, or out and back),
             pressed a mouse button, or injected input from an untrusted source
  check_after_input() -> authorize the immediately preceding computer-input call:
             drain only our known XTest pointer events, update the pointer anchor,
             and enforce the same physical intervention limits
  click(x, y, rect, expected) -> verify window visibility/focus/topmost and that
             the pixels in local rect match expected within codec tolerance, then
             click local (x, y) through XTest, compensating for window movement,
             and restore the pointer.

MIT-SHM uses anonymous file descriptors. Closing the X connection also drops
server references after an abnormal exit. The X server grab
in click() is held only for the final verify+click and is released in finally
(and automatically by the server if the connection dies).
"""
import ctypes
import mmap
import os
import signal
import threading

import numpy as np


# ---------------------------------------------------------------------------
# Libraries

def _load(names):
    for name in names:
        try:
            return ctypes.CDLL(name)
        except OSError:
            pass
    return None


_x11 = _load(("libX11.so.6", "libX11.so"))
_xext = _load(("libXext.so.6", "libXext.so"))
_xtst = _load(("libXtst.so.6", "libXtst.so"))
_xi = _load(("libXi.so.6", "libXi.so"))
_xcomp = _load(("libXcomposite.so.1", "libXcomposite.so"))
if _x11 is None:
    raise RuntimeError("libX11 is required for screen_x11")
_xcb = ctypes.CDLL("libxcb.so.1")
_xcb_shm = ctypes.CDLL("libxcb-shm.so.0")
_xlib_xcb = ctypes.CDLL("libX11-xcb.so.1")

# XI2 event ids
_XI_RAW_BUTTON_PRESS = 15
_XI_RAW_BUTTON_RELEASE = 16
_XI_RAW_MOTION = 17
_RAW_POINTER_EVENTS = (_XI_RAW_BUTTON_PRESS, _XI_RAW_BUTTON_RELEASE, _XI_RAW_MOTION)

_GENERIC_EVENT = 35
_ZPIXMAP = 2
_IS_VIEWABLE = 2

# Physical pointer jitter (px, per axis) tolerated between checks.
_JITTER_PX = 3
_BUTTON_MASK = 0x1F00
# Visible compression/cursor noise tolerance for target pixel verification.
_TARGET_MAX_MEAN_DIFF = 6.0
_TARGET_PIXEL_CHANGE = 16
_TARGET_MAX_CHANGED_FRACTION = 0.005
_TARGET_STRONG_CHANGE = 64
_TARGET_LOCAL_RADIUS = 48


# ---------------------------------------------------------------------------
# ctypes structures / prototypes

class _XErrorEvent(ctypes.Structure):
    _fields_ = [
        ("type", ctypes.c_int),
        ("display", ctypes.c_void_p),
        ("resourceid", ctypes.c_ulong),
        ("serial", ctypes.c_ulong),
        ("error_code", ctypes.c_ubyte),
        ("request_code", ctypes.c_ubyte),
        ("minor_code", ctypes.c_ubyte),
    ]


class _XWindowAttributes(ctypes.Structure):
    _fields_ = [
        ("x", ctypes.c_int),
        ("y", ctypes.c_int),
        ("width", ctypes.c_int),
        ("height", ctypes.c_int),
        ("border_width", ctypes.c_int),
        ("depth", ctypes.c_int),
        ("visual", ctypes.c_void_p),
        ("root", ctypes.c_ulong),
        ("c_class", ctypes.c_int),
        ("bit_gravity", ctypes.c_int),
        ("win_gravity", ctypes.c_int),
        ("backing_store", ctypes.c_int),
        ("backing_planes", ctypes.c_ulong),
        ("backing_pixel", ctypes.c_ulong),
        ("save_under", ctypes.c_int),
        ("colormap", ctypes.c_ulong),
        ("map_installed", ctypes.c_int),
        ("map_state", ctypes.c_int),
        ("all_event_masks", ctypes.c_long),
        ("your_event_mask", ctypes.c_long),
        ("do_not_propagate_mask", ctypes.c_long),
        ("override_redirect", ctypes.c_int),
        ("screen", ctypes.c_void_p),
    ]


class _XShmSegmentInfo(ctypes.Structure):
    _fields_ = [
        ("shmseg", ctypes.c_ulong),
        ("shmid", ctypes.c_int),
        ("shmaddr", ctypes.c_void_p),
        ("readOnly", ctypes.c_int),
    ]


class _XImage(ctypes.Structure):
    _fields_ = [
        ("width", ctypes.c_int),
        ("height", ctypes.c_int),
        ("xoffset", ctypes.c_int),
        ("format", ctypes.c_int),
        ("data", ctypes.c_void_p),
        ("byte_order", ctypes.c_int),
        ("bitmap_unit", ctypes.c_int),
        ("bitmap_bit_order", ctypes.c_int),
        ("bitmap_pad", ctypes.c_int),
        ("depth", ctypes.c_int),
        ("bytes_per_line", ctypes.c_int),
        ("bits_per_pixel", ctypes.c_int),
        ("red_mask", ctypes.c_ulong),
        ("green_mask", ctypes.c_ulong),
        ("blue_mask", ctypes.c_ulong),
        ("obdata", ctypes.c_void_p),
    ]


class _XGenericEventCookie(ctypes.Structure):
    _fields_ = [
        ("type", ctypes.c_int),
        ("serial", ctypes.c_ulong),
        ("send_event", ctypes.c_int),
        ("display", ctypes.c_void_p),
        ("extension", ctypes.c_int),
        ("evtype", ctypes.c_int),
        ("cookie", ctypes.c_uint),
        ("data", ctypes.c_void_p),
    ]


class _XIValuatorState(ctypes.Structure):
    _fields_ = [
        ("num_masks", ctypes.c_int),
        ("masks", ctypes.POINTER(ctypes.c_ubyte)),
        ("values", ctypes.c_void_p),
    ]


class _XIRawEvent(ctypes.Structure):
    _fields_ = [
        ("type", ctypes.c_int),
        ("serial", ctypes.c_ulong),
        ("send_event", ctypes.c_int),
        ("display", ctypes.c_void_p),
        ("extension", ctypes.c_int),
        ("evtype", ctypes.c_int),
        ("time", ctypes.c_ulong),
        ("deviceid", ctypes.c_int),
        ("sourceid", ctypes.c_int),
        ("detail", ctypes.c_int),
        ("flags", ctypes.c_int),
        ("valuators", _XIValuatorState),
        ("raw_values", ctypes.c_void_p),
    ]


class _XIEventMask(ctypes.Structure):
    _fields_ = [
        ("deviceid", ctypes.c_int),
        ("mask_len", ctypes.c_int),
        ("mask", ctypes.POINTER(ctypes.c_ubyte)),
    ]


class _XIValuatorClassInfo(ctypes.Structure):
    _fields_ = [
        ("type", ctypes.c_int), ("sourceid", ctypes.c_int), ("number", ctypes.c_int),
        ("label", ctypes.c_ulong), ("min", ctypes.c_double), ("max", ctypes.c_double),
        ("value", ctypes.c_double), ("resolution", ctypes.c_int), ("mode", ctypes.c_int),
    ]


class _XIDeviceInfo(ctypes.Structure):
    _fields_ = [
        ("deviceid", ctypes.c_int),
        ("name", ctypes.c_char_p),
        ("use", ctypes.c_int),
        ("attachment", ctypes.c_int),
        ("enabled", ctypes.c_int),
        ("num_classes", ctypes.c_int),
        ("classes", ctypes.POINTER(ctypes.POINTER(_XIValuatorClassInfo))),
    ]


dpy_p = ctypes.c_void_p
ulong_p = ctypes.POINTER(ctypes.c_ulong)
int_p = ctypes.POINTER(ctypes.c_int)
uint_p = ctypes.POINTER(ctypes.c_uint)


def _proto(lib, name, argtypes, restype):
    fn = getattr(lib, name)
    fn.argtypes = argtypes
    fn.restype = restype
    return fn


_XOpenDisplay = _proto(_x11, "XOpenDisplay", [ctypes.c_char_p], dpy_p)
_XCloseDisplay = _proto(_x11, "XCloseDisplay", [dpy_p], ctypes.c_int)
_XDefaultRootWindow = _proto(_x11, "XDefaultRootWindow", [dpy_p], ctypes.c_ulong)
_XDefaultScreen = _proto(_x11, "XDefaultScreen", [dpy_p], ctypes.c_int)
_XSync = _proto(_x11, "XSync", [dpy_p, ctypes.c_int], ctypes.c_int)
_XPending = _proto(_x11, "XPending", [dpy_p], ctypes.c_int)
_XNextEvent = _proto(_x11, "XNextEvent", [dpy_p, ctypes.c_void_p], ctypes.c_int)
_XQueryExtension = _proto(
    _x11,
    "XQueryExtension",
    [dpy_p, ctypes.c_char_p, int_p, int_p, int_p],
    ctypes.c_int,
)
_XGetWindowAttributes = _proto(
    _x11, "XGetWindowAttributes", [dpy_p, ctypes.c_ulong, ctypes.POINTER(_XWindowAttributes)], ctypes.c_int
)
_XTranslateCoordinates = _proto(
    _x11,
    "XTranslateCoordinates",
    [dpy_p, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_int, ctypes.c_int, int_p, int_p, ulong_p],
    ctypes.c_int,
)
_XQueryTree = _proto(
    _x11,
    "XQueryTree",
    [dpy_p, ctypes.c_ulong, ulong_p, ulong_p, ctypes.POINTER(ctypes.POINTER(ctypes.c_ulong)), uint_p],
    ctypes.c_int,
)
_XFree = _proto(_x11, "XFree", [ctypes.c_void_p], ctypes.c_int)
_XGetInputFocus = _proto(_x11, "XGetInputFocus", [dpy_p, ulong_p, int_p], ctypes.c_int)
_XQueryPointer = _proto(
    _x11,
    "XQueryPointer",
    [dpy_p, ctypes.c_ulong, ulong_p, ulong_p, int_p, int_p, int_p, int_p, uint_p],
    ctypes.c_int,
)
_XGrabServer = _proto(_x11, "XGrabServer", [dpy_p], ctypes.c_int)
_XUngrabServer = _proto(_x11, "XUngrabServer", [dpy_p], ctypes.c_int)
_grab_pointer = _proto(_x11, "XGrabPointer", [dpy_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_uint,
    ctypes.c_int, ctypes.c_int, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_ulong], ctypes.c_int)
_ungrab_pointer = _proto(_x11, "XUngrabPointer", [dpy_p, ctypes.c_ulong], ctypes.c_int)
_grab_keyboard = _proto(_x11, "XGrabKeyboard", [dpy_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_ulong], ctypes.c_int)
_ungrab_keyboard = _proto(_x11, "XUngrabKeyboard", [dpy_p, ctypes.c_ulong], ctypes.c_int)
_keycode = _proto(_x11, "XKeysymToKeycode", [dpy_p, ctypes.c_ulong], ctypes.c_ubyte)
_lookup = _proto(_x11, "XkbLookupKeySym", [dpy_p, ctypes.c_ubyte, ctypes.c_uint, uint_p, ulong_p], ctypes.c_int)
_grab_key = _proto(_x11, "XGrabKey", [dpy_p, ctypes.c_int, ctypes.c_uint, ctypes.c_ulong,
                                    ctypes.c_int, ctypes.c_int, ctypes.c_int], ctypes.c_int)
_ungrab_key = _proto(_x11, "XUngrabKey", [dpy_p, ctypes.c_int, ctypes.c_uint, ctypes.c_ulong], ctypes.c_int)
_XFreePixmap = _proto(_x11, "XFreePixmap", [dpy_p, ctypes.c_ulong], ctypes.c_int)
_XDestroyImage = _proto(_x11, "XDestroyImage", [dpy_p], ctypes.c_int)
_XWarpPointer = _proto(
    _x11,
    "XWarpPointer",
    [dpy_p, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_int, ctypes.c_int, ctypes.c_uint, ctypes.c_uint, ctypes.c_int, ctypes.c_int],
    ctypes.c_int,
)

_XERROR_HANDLER = ctypes.CFUNCTYPE(ctypes.c_int, dpy_p, ctypes.POINTER(_XErrorEvent))
_XSetErrorHandler = _proto(_x11, "XSetErrorHandler", [_XERROR_HANDLER], ctypes.c_void_p)

if _xext is not None:
    _XShmQueryExtension = _proto(_xext, "XShmQueryExtension", [dpy_p], ctypes.c_int)
    _XShmCreateImage = _proto(
        _xext,
        "XShmCreateImage",
        [dpy_p, ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_void_p, ctypes.POINTER(_XShmSegmentInfo), ctypes.c_uint, ctypes.c_uint],
        ctypes.c_void_p,
    )
    _XShmDetach = _proto(_xext, "XShmDetach", [dpy_p, ctypes.POINTER(_XShmSegmentInfo)], ctypes.c_int)
    _XShmGetImage = _proto(
        _xext, "XShmGetImage", [dpy_p, ctypes.c_ulong, ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_ulong], ctypes.c_int
    )
else:
    _XShmQueryExtension = None

if _xtst is not None:
    _XTestQueryExtension = _proto(_xtst, "XTestQueryExtension", [dpy_p, int_p, int_p, int_p, int_p], ctypes.c_int)
    _XTestFakeMotionEvent = _proto(_xtst, "XTestFakeMotionEvent", [dpy_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_ulong], ctypes.c_int)
    _XTestFakeButtonEvent = _proto(_xtst, "XTestFakeButtonEvent", [dpy_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong], ctypes.c_int)
    _send_key = _proto(_xtst, "XTestFakeKeyEvent", [dpy_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong], ctypes.c_int)

if _xi is not None:
    _XIQueryVersion = _proto(_xi, "XIQueryVersion", [dpy_p, int_p, int_p], ctypes.c_int)
    _XISelectEvents = _proto(_xi, "XISelectEvents", [dpy_p, ctypes.c_ulong, ctypes.POINTER(_XIEventMask), ctypes.c_int], ctypes.c_int)
    _XIQueryDevice = _proto(_xi, "XIQueryDevice", [dpy_p, ctypes.c_int, int_p], ctypes.POINTER(_XIDeviceInfo))
    _XIFreeDeviceInfo = _proto(_xi, "XIFreeDeviceInfo", [ctypes.POINTER(_XIDeviceInfo)], None)
    _XGetEventData = _proto(_xi, "XGetEventData", [dpy_p, ctypes.c_void_p], ctypes.c_int)
    _XFreeEventData = _proto(_xi, "XFreeEventData", [dpy_p, ctypes.c_void_p], None)

if _xcomp is not None:
    _XCompositeQueryExtension = _proto(_xcomp, "XCompositeQueryExtension", [dpy_p, int_p, int_p], ctypes.c_int)
    _XCompositeNameWindowPixmap = _proto(_xcomp, "XCompositeNameWindowPixmap", [dpy_p, ctypes.c_ulong], ctypes.c_ulong)
    _XCompositeRedirectWindow = _proto(_xcomp, "XCompositeRedirectWindow", [dpy_p, ctypes.c_ulong, ctypes.c_int], None)
    _XCompositeUnredirectWindow = _proto(_xcomp, "XCompositeUnredirectWindow", [dpy_p, ctypes.c_ulong, ctypes.c_int], None)

_connection = _proto(_xlib_xcb, "XGetXCBConnection", [dpy_p], dpy_p)
_generate_id = _proto(_xcb, "xcb_generate_id", [dpy_p], ctypes.c_uint)
_attach_fd = _proto(_xcb_shm, "xcb_shm_attach_fd_checked",
                    [dpy_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ubyte], ctypes.c_uint)
_request_check = _proto(_xcb, "xcb_request_check", [dpy_p, ctypes.c_uint], ctypes.c_void_p)

# Xlib requires XInitThreads before any other Xlib call in a multithreaded process.
try:
    _x11.XInitThreads.restype = ctypes.c_int
    _x11.XInitThreads()
except Exception:
    pass


# ---------------------------------------------------------------------------
# Process-wide Xlib state (protected by _X_LOCK)

_X_LOCK = threading.RLock()
_errors = []


def _on_x_error(dpy, errp):
    try:
        ev = errp.contents
        _errors.append((int(ev.error_code), int(ev.request_code), int(ev.minor_code)))
        if len(_errors) > 100:
            del _errors[:-100]
    except Exception:
        pass
    return 0


_xerror_cb = _XERROR_HANDLER(_on_x_error)
_XSetErrorHandler(_xerror_cb)


def _take_errors():
    if _errors:
        errs = list(_errors)
        _errors.clear()
        return errs
    return []


def target_matches(current, expected):
    """True when captured pixels match expected within codec/cursor noise.

    Compression artifacts (measured mean drift about 2.4/255 on AnyDesk) pass,
    including low-contrast regions. A localized changed target (color swap with
    the same luminance, disappearance, or shifted control) leaves enough
    per-pixel difference to fail, and any strong pixel change fails.
    """
    cur = np.asarray(current)
    exp = np.asarray(expected)
    if cur.shape != exp.shape or cur.size == 0:
        return False
    diff = np.abs(cur.astype(np.int16) - exp.astype(np.int16))
    if float(diff.mean()) > _TARGET_MAX_MEAN_DIFF:
        return False
    pixel_diff = diff.max(axis=2)
    if int(np.count_nonzero(pixel_diff > _TARGET_STRONG_CHANGE)):
        return False
    pixels = diff.shape[0] * diff.shape[1]
    changed = int(np.count_nonzero(pixel_diff > _TARGET_PIXEL_CHANGE))
    return changed / pixels <= _TARGET_MAX_CHANGED_FRACTION


def _read_motion_axes(mask, vals):
    """Decode present pointer axes from an XI2 raw motion valuator mask.

    XI2 raw values are ordered by set mask bits, so a y-only report stores y
    at index 0.
    """
    m = int(mask) & 0x03
    if not m:
        return None
    if m == 0x03:
        return float(vals[0]), float(vals[1])
    value = float(vals[0])
    return (value, None) if m == 0x01 else (None, value)


def _frame_matches(current, expected, x, y):
    """Whole-frame mean check plus an independent strict local target check.

    Large frames avoid full-frame float copies; unrelated blinking carets far
    from (x, y) only move the mean by a negligible amount, while a small change
    at the click target is caught locally.
    """
    cur = np.asarray(current)
    exp = np.asarray(expected)
    if cur.shape != exp.shape or cur.size == 0:
        return False
    diff = np.abs(cur.astype(np.int16) - exp.astype(np.int16))
    if float(diff.sum(dtype=np.int64)) / diff.size > _TARGET_MAX_MEAN_DIFF:
        return False
    h, w = diff.shape[:2]
    if not (0 <= x < w and 0 <= y < h) or diff[y, x].max() > _TARGET_PIXEL_CHANGE:
        return False
    x0 = max(0, int(x) - _TARGET_LOCAL_RADIUS)
    x1 = min(w, int(x) + _TARGET_LOCAL_RADIUS + 1)
    y0 = max(0, int(y) - _TARGET_LOCAL_RADIUS)
    y1 = min(h, int(y) + _TARGET_LOCAL_RADIUS + 1)
    if x0 >= x1 or y0 >= y1:
        return False
    return target_matches(cur[y0:y1, x0:x1], exp[y0:y1, x0:x1])


def _block_term_signals():
    """Return old mask after blocking SIGTERM/SIGINT on this thread, or None."""
    try:
        sigs = {signal.SIGTERM, signal.SIGINT}
        return signal.pthread_sigmask(signal.SIG_BLOCK, sigs)
    except (AttributeError, ValueError, OSError):
        return None


def _restore_signal_mask(old):
    if old is None:
        return
    try:
        signal.pthread_sigmask(signal.SIG_SETMASK, old)
    except (AttributeError, ValueError, OSError):
        pass


class Screen:
    def __init__(self, xid, clicking=False):
        try:
            xid = int(xid)
        except Exception:
            raise ValueError("xid must be an integer window id")
        if xid < 0:
            raise ValueError("xid must be non-negative")
        self._given_xid = xid
        self.xid = xid
        self.clicking = bool(clicking)
        self._dpy = None
        self._screen = 0
        self._root = 0
        self._closed = False
        self._shm = _xext is not None and _XShmQueryExtension is not None
        self._composite = False
        self._comp_redirect_mode = 0
        self._redirected = set()
        self._xi2 = False
        self._xi_opcode = 0
        self._xtest = False
        self._xtest_sourceid = None
        self._event_buf = (ctypes.c_ulong * 24)()
        self._pointer_ref = (0, 0)
        self._track_pos = (0, 0)
        self._home_pointer = None
        self._saved_pointer = (0, 0)
        self._pointer_dirty = False
        self._mapping = None
        self._active_grabbed = False
        self._intervened = False
        self._intervention_reason = "user intervention detected"
        self._source_modes = {}

    # -- context manager ---------------------------------------------------

    def __enter__(self):
        with _X_LOCK:
            if self._closed:
                raise RuntimeError("Screen is closed")
            if self._dpy is not None:
                return self
            _XSetErrorHandler(_xerror_cb)
            dpy = _XOpenDisplay(None)
            if not dpy:
                raise RuntimeError("cannot open X display (is DISPLAY set?)")
            self._dpy = dpy
            self._screen = int(_XDefaultScreen(dpy))
            self._root = int(_XDefaultRootWindow(dpy))
            self.xid = self._root if self._given_xid == 0 else self._given_xid

            # MIT-SHM is required for capture.
            if not (self._shm and _XShmQueryExtension(dpy)):
                self._close_display_locked()
                raise RuntimeError("X MIT-SHM extension is not available")
            self._shm = True

            # Composite lets us read a covered window's own pixels.
            if _xcomp is not None:
                ev = ctypes.c_int()
                er = ctypes.c_int()
                if _XCompositeQueryExtension(dpy, ctypes.byref(ev), ctypes.byref(er)):
                    self._composite = True

            # XTest for guarded clicks.
            if _xtst is not None:
                ev = ctypes.c_int()
                er = ctypes.c_int()
                maj = ctypes.c_int()
                mino = ctypes.c_int()
                if _XTestQueryExtension(dpy, ctypes.byref(ev), ctypes.byref(er), ctypes.byref(maj), ctypes.byref(mino)):
                    self._xtest = True
                else:
                    self._xtest = False

            self._setup_event_monitor_locked()
            if self.clicking and (not self._xi2 or self._xtest_sourceid is None):
                self._close_display_locked()
                raise RuntimeError("XI2 pointer intervention monitoring unavailable")

            # Baseline pointer position after event selection is active.
            self._pointer_ref = self._query_pointer_locked()
            self._track_pos = self._pointer_ref
            self._home_pointer = self._pointer_ref
            self._saved_pointer = self._pointer_ref
            self._pointer_dirty = False
            self._intervened = False
            return self

    def __exit__(self, exc_type, exc, tb):
        self.close()
        return False

    def close(self):
        with _X_LOCK:
            if self._dpy is None:
                self._closed = True
                return
            try:
                target = self._home_pointer if self.clicking else None
                if target is None and self._pointer_dirty:
                    target = self._saved_pointer
                if target is not None:
                    try:
                        cur = self._query_pointer_locked()
                    except Exception:
                        cur = None
                    if cur != target:
                        self._restore_pointer_locked(target)
                    self._pointer_dirty = False
            except Exception:
                pass
            if self._active_grabbed:
                try:
                    _XUngrabServer(self._dpy)
                    _XSync(self._dpy, 0)
                except Exception:
                    pass
                self._active_grabbed = False
            for w in list(self._redirected):
                try:
                    _take_errors()
                    _XCompositeUnredirectWindow(self._dpy, w, self._comp_redirect_mode)
                    _XSync(self._dpy, 0)
                    _take_errors()
                except Exception:
                    pass
            self._redirected.clear()
            self._release_shm_locked()
            self._close_display_locked()
            self._closed = True

    def __del__(self):
        try:
            self.close()
        except Exception:
            pass

    def _release_shm_locked(self):
        if self._mapping is not None:
            self._mapping.close()
            self._mapping = None

    def _close_display_locked(self):
        if self._dpy is not None:
            try:
                _XCloseDisplay(self._dpy)
            except Exception:
                pass
            _take_errors()
            self._dpy = None

    def _ensure_open_locked(self):
        if self._dpy is None or self._closed:
            raise RuntimeError("Screen is not open (use with Screen(...) as screen)")

    # -- setup -------------------------------------------------------------

    def _setup_event_monitor_locked(self):
        self._xi2 = False
        self._xtest_sourceid = None
        if _xi is None:
            return
        ev = ctypes.c_int()
        er = ctypes.c_int()
        op = ctypes.c_int()
        if not _XQueryExtension(self._dpy, b"XInputExtension", ctypes.byref(op), ctypes.byref(ev), ctypes.byref(er)):
            return
        opcode = int(op.value)
        maj = ctypes.c_int(2)
        mino = ctypes.c_int(2)
        _take_errors()
        rc = _XIQueryVersion(self._dpy, ctypes.byref(maj), ctypes.byref(mino))
        if rc != 0 or _take_errors():
            return
        try:
            mask = (ctypes.c_ubyte * 4)()
            for e in _RAW_POINTER_EVENTS:
                mask[e // 8] |= 1 << (e % 8)
            em = _XIEventMask(1, 4, mask)  # XIAllMasterDevices
            _take_errors()
            _XISelectEvents(self._dpy, self._root, ctypes.byref(em), 1)
            _XSync(self._dpy, 0)
            if _take_errors():
                return
        except Exception:
            return
        self._xi2 = True
        self._xi_opcode = opcode
        self._xtest_sourceid = self._find_xtest_pointer_locked()
        # Drop any events queued during selection setup.
        self._drain_events_locked()

    def _find_xtest_pointer_locked(self):
        try:
            n = ctypes.c_int()
            _take_errors()
            devs = _XIQueryDevice(self._dpy, 0, ctypes.byref(n))
            if not devs:
                _take_errors()
                return None
            sid = None
            try:
                for i in range(int(n.value)):
                    d = devs[i]
                    name = d.name or b""
                    if int(d.use) != 3:  # XISlavePointer
                        continue
                    if name == b"Virtual core XTEST pointer":
                        sid = int(d.deviceid)
                    # XI2 declares each axis mode. Never infer it from the final
                    # pointer location: takeover can warp back before we drain.
                    for j in range(d.num_classes):
                        axis = d.classes[j].contents
                        if axis.type == 2 and axis.number in (0, 1) and axis.mode in (0, 1):
                            self._source_modes[d.deviceid, axis.number] = axis.mode
            finally:
                _XIFreeDeviceInfo(devs)
            _take_errors()
            return sid
        except Exception:
            _take_errors()
            return None

    # -- X error / attribute helpers --------------------------------------

    def _attrs_of_locked(self, window, quiet=False):
        att = _XWindowAttributes()
        if not quiet:
            _take_errors()
        rv = _XGetWindowAttributes(self._dpy, window, ctypes.byref(att))
        errs = _take_errors()
        if not rv or errs:
            if quiet:
                return None
            raise RuntimeError(f"window 0x{window:x} is not accessible (X error {errs})")
        return att

    def _attrs_locked(self):
        return self._attrs_of_locked(self.xid)

    def _geometry_from_attrs_locked(self, att):
        if self.xid == self._root:
            return (0, 0, int(att.width), int(att.height))
        x = ctypes.c_int()
        y = ctypes.c_int()
        child = ctypes.c_ulong()
        _take_errors()
        ok = _XTranslateCoordinates(
            self._dpy, self.xid, self._root, 0, 0, ctypes.byref(x), ctypes.byref(y), ctypes.byref(child)
        )
        errs = _take_errors()
        if not ok or errs:
            raise RuntimeError(f"window 0x{self.xid:x} origin is not accessible (X error {errs})")
        return (int(x.value), int(y.value), int(att.width), int(att.height))

    def geometry(self):
        with _X_LOCK:
            self._ensure_open_locked()
            att = self._attrs_locked()
            return self._geometry_from_attrs_locked(att)

    # -- capture -----------------------------------------------------------

    def _name_window_pixmap_locked(self):
        if not self._composite:
            raise RuntimeError("X Composite extension is not available for window capture")
        _take_errors()
        pix = int(_XCompositeNameWindowPixmap(self._dpy, self.xid))
        _XSync(self._dpy, 0)
        errs = _take_errors()
        if pix and not errs:
            return pix
        # A BadMatch means the window is not redirected yet.  Redirect it once
        # with Automatic so the server keeps painting it and updates the pixmap.
        if self.xid not in self._redirected:
            _take_errors()
            _XCompositeRedirectWindow(self._dpy, self.xid, self._comp_redirect_mode)
            _XSync(self._dpy, 0)
            rerrs = _take_errors()
            if rerrs:
                raise RuntimeError(f"cannot redirect window 0x{self.xid:x} for capture (X error {rerrs})")
            self._redirected.add(self.xid)
        else:
            # Already redirected; a BadMatch here is a real failure.
            raise RuntimeError(f"cannot name pixmap for window 0x{self.xid:x} (X error {errs})")
        _take_errors()
        pix = int(_XCompositeNameWindowPixmap(self._dpy, self.xid))
        _XSync(self._dpy, 0)
        errs = _take_errors()
        if not pix or errs:
            raise RuntimeError(f"cannot name pixmap for window 0x{self.xid:x} (X error {errs})")
        return pix

    def _capture_locked(self, rect):
        try:
            if len(rect) != 4:
                raise ValueError("rect must be (x, y, w, h)")
            rx, ry, rw, rh = (int(v) for v in rect)
        except ValueError:
            raise
        except Exception:
            raise ValueError("rect must be (x, y, w, h)")
        if rw <= 0 or rh <= 0:
            raise ValueError("capture rect width and height must be positive")
        att = self._attrs_locked()
        if int(att.map_state) != _IS_VIEWABLE:
            raise RuntimeError(f"window 0x{self.xid:x} is not viewable")
        ww, hh = int(att.width), int(att.height)
        if rx < 0 or ry < 0 or rw <= 0 or rh <= 0 or rx + rw > ww or ry + rh > hh:
            raise ValueError(f"capture rect {(rx, ry, rw, rh)} outside window {ww}x{hh}")
        if self.xid == self._root:
            return self._shm_capture_locked(self.xid, att.visual, int(att.depth), rx, ry, rw, rh)
        pixmap = self._name_window_pixmap_locked()
        try:
            return self._shm_capture_locked(pixmap, att.visual, int(att.depth), rx, ry, rw, rh)
        finally:
            try:
                _take_errors()
                _XFreePixmap(self._dpy, pixmap)
            except Exception:
                pass

    def _shm_capture_locked(self, drawable, visual, depth, rx, ry, rw, rh):
        nbytes = rw * rh * 4
        # XCB owns the fd passed to attach_fd. No persistent SysV ID, even
        # if the worker is killed between allocation and attachment.
        fd = os.memfd_create("screen-ocr")
        try:
            os.ftruncate(fd, nbytes)
            self._release_shm_locked()
            self._mapping = mmap.mmap(fd, nbytes)
            addr = ctypes.addressof(ctypes.c_char.from_buffer(self._mapping))
            _XSync(self._dpy, 0)
            conn = _connection(self._dpy)
            shmid = _generate_id(conn)
            cookie = _attach_fd(conn, shmid, fd, 0)
            fd = -1
            err = _request_check(conn, cookie)
            if err:
                _XFree(err)
                raise RuntimeError("MIT-SHM 1.2 fd attachment rejected")
        finally:
            if fd >= 0:
                os.close(fd)

        seg = _XShmSegmentInfo()
        seg.shmseg = shmid
        seg.shmid = -1
        seg.shmaddr = addr
        seg.readOnly = 0
        imgp = None
        attached = True
        try:
            _take_errors()
            imgp = _XShmCreateImage(
                self._dpy, visual, depth, _ZPIXMAP, addr, ctypes.byref(seg), rw, rh
            )
            errs = _take_errors()
            if not imgp or errs:
                raise RuntimeError(f"XShmCreateImage failed (X error {errs})")

            _take_errors()
            ok = _XShmGetImage(self._dpy, drawable, imgp, rx, ry, ctypes.c_ulong(-1).value)
            errs = _take_errors()
            if not ok or errs:
                raise RuntimeError(f"XShmGetImage failed (X error {errs})")
            img = ctypes.cast(imgp, ctypes.POINTER(_XImage)).contents
            bpl = int(img.bytes_per_line)
            bpp = int(img.bits_per_pixel)
            if bpp != 32 or int(img.byte_order) != 0 or bpl < rw * 4:
                raise RuntimeError(f"unsupported X image format (bpp={bpp}, line={bpl}, order={img.byte_order})")
            if not img.data:
                raise RuntimeError("XShmGetImage returned no data")
            total = bpl * rh
            carr = (ctypes.c_ubyte * total).from_address(int(img.data))
            arr = np.frombuffer(carr, dtype=np.uint8).reshape(rh, bpl)
            pixels = arr[:, : rw * 4].reshape(rh, rw, 4)
            # copy() makes the result independent, C-contiguous BGR.
            return np.ascontiguousarray(pixels[:, :, :3])
        finally:
            if attached:
                try:
                    _take_errors()
                    _XShmDetach(self._dpy, ctypes.byref(seg))
                    _XSync(self._dpy, 0)
                    _take_errors()
                except Exception:
                    pass
            if imgp:
                try:
                    img = ctypes.cast(imgp, ctypes.POINTER(_XImage)).contents
                    # XDestroyImage must not XFree the shm mapping.
                    img.data = None
                except Exception:
                    pass
                try:
                    _take_errors()
                    _XDestroyImage(imgp)
                    _take_errors()
                except Exception:
                    pass

    def capture(self, rect):
        with _X_LOCK:
            self._ensure_open_locked()
            return self._capture_locked(rect)

    # -- pointer / event monitoring ---------------------------------------

    def _query_pointer_state_locked(self):
        root_ret = ctypes.c_ulong()
        child = ctypes.c_ulong()
        rx = ctypes.c_int()
        ry = ctypes.c_int()
        wx = ctypes.c_int()
        wy = ctypes.c_int()
        mask = ctypes.c_uint()
        _take_errors()
        ok = _XQueryPointer(
            self._dpy,
            self._root,
            ctypes.byref(root_ret),
            ctypes.byref(child),
            ctypes.byref(rx),
            ctypes.byref(ry),
            ctypes.byref(wx),
            ctypes.byref(wy),
            ctypes.byref(mask),
        )
        errs = _take_errors()
        if not ok or errs:
            raise RuntimeError(f"cannot query pointer (X error {errs})")
        return (int(rx.value), int(ry.value), int(mask.value))

    def _query_pointer_locked(self):
        x, y, _ = self._query_pointer_state_locked()
        return (x, y)

    def _drain_raw_events_locked(self, ignore_sources=None):
        """Drain queued raw pointer events as (sourceid, evtype, position).

        Motion contains the device's processed valuators, in mask order.
        """
        _XSync(self._dpy, 0)
        events = []
        buf = self._event_buf
        while _XPending(self._dpy) > 0:
            _XNextEvent(self._dpy, buf)
            g = ctypes.cast(buf, ctypes.POINTER(_XGenericEventCookie)).contents
            if int(g.type) != _GENERIC_EVENT or not self._xi2:
                continue
            evtype = int(g.evtype)
            if int(g.extension) != self._xi_opcode or evtype not in _RAW_POINTER_EVENTS:
                continue
            sourceid = None
            pos = None
            if _xi is not None and _XGetEventData(self._dpy, ctypes.cast(buf, ctypes.c_void_p)):
                try:
                    raw = ctypes.cast(g.data, ctypes.POINTER(_XIRawEvent)).contents
                    sourceid = int(raw.sourceid)
                    if evtype == _XI_RAW_MOTION:
                        try:
                            vs = raw.valuators
                            if vs.masks and int(vs.num_masks) >= 1:
                                mask = int(vs.masks[0])
                                ptr = vs.values
                                if mask & 0x03 and ptr:
                                    vals = ctypes.cast(ptr, ctypes.POINTER(ctypes.c_double))
                                    pos = _read_motion_axes(mask, vals)
                        except Exception:
                            pos = None
                except Exception:
                    pass
                finally:
                    try:
                        _XFreeEventData(self._dpy, ctypes.cast(buf, ctypes.c_void_p))
                    except Exception:
                        pass
            # Note: if XGetEventData failed, the event still counts.
            if sourceid is None:
                sourceid = -1
            if ignore_sources is not None and sourceid in ignore_sources:
                continue
            events.append((sourceid, evtype, pos))
        _take_errors()
        return events

    def _drain_events_locked(self, ignore_sources=None):
        """Drain queued X events; return list of raw pointer event sourceids."""
        return [sourceid for sourceid, _, _ in self._drain_raw_events_locked(ignore_sources)]

    def _latched_intervention(self, reason):
        self._intervened = True
        self._intervention_reason = reason

    def _moved_beyond_jitter_locked(self, pos, ref=None):
        rx, ry = self._pointer_ref if ref is None else ref
        return abs(pos[0] - rx) > _JITTER_PX or abs(pos[1] - ry) > _JITTER_PX

    def _evaluate_raw_events_locked(self, events, ignore_sources=None):
        ignored = ignore_sources or ()
        anchor = list(self._pointer_ref)
        state = list(self._track_pos)
        xtest = self._xtest_sourceid
        for sourceid, evtype, pos in events:
            if sourceid in ignored:
                if evtype == _XI_RAW_MOTION and pos is not None:
                    for i, value in enumerate(pos):
                        if value is not None:
                            anchor[i] = value
                continue
            if evtype in (_XI_RAW_BUTTON_PRESS, _XI_RAW_BUTTON_RELEASE):
                return f"user mouse button intervention detected (raw button event from source {sourceid})"
            if sourceid < 0 or (xtest is not None and sourceid == xtest):
                return f"user input intervention detected from untrusted source {sourceid} (raw pointer event)"
            if evtype == _XI_RAW_MOTION and pos is None:
                return f"user pointer movement intervention detected (raw motion without coordinates from source {sourceid})"
            if evtype != _XI_RAW_MOTION:
                continue
            for i, value in enumerate(pos):
                if value is None:
                    continue
                mode = self._source_modes.get((sourceid, i))
                if mode is None or not np.isfinite(value):
                    return "user pointer intervention detected (unknown motion axis)"
                if mode == 0:  # XIModeRelative; retain subpixel motion across drains
                    state[i] += value
                else:
                    state[i] = self._pointer_ref[i] + value - anchor[i]
            if self._moved_beyond_jitter_locked(state):
                return "user pointer movement intervention detected (raw motion exceeded jitter budget)"
        self._track_pos = tuple(state)
        return None

    def _check_locked(self, ignore_sources=None):
        if not self.clicking:
            return
        if self._intervened:
            raise RuntimeError(self._intervention_reason)
        events = self._drain_raw_events_locked() if self._xi2 else []
        x, y, mask = self._query_pointer_state_locked()
        pos = (x, y)
        if self._xi2:
            reason = self._evaluate_raw_events_locked(events, ignore_sources)
            if reason:
                self._latched_intervention(reason)
                raise RuntimeError(reason)
        if self._moved_beyond_jitter_locked(pos):
            self._latched_intervention(
                f"user pointer movement intervention detected ({self._pointer_ref} -> {pos})"
            )
            raise RuntimeError(self._intervention_reason)
        if mask & _BUTTON_MASK:
            self._latched_intervention("user mouse button intervention detected (button held)")
            raise RuntimeError(self._intervention_reason)

    def check(self):
        with _X_LOCK:
            self._ensure_open_locked()
            self._check_locked()

    def _check_after_input_locked(self):
        # Ignore our injected events, not physical events. The computer tool
        # restores the pointer, so the original displacement limit still applies.
        xtest = self._xtest_sourceid
        self._check_locked({xtest} if xtest is not None else None)

    def check_after_input(self):
        with _X_LOCK:
            self._ensure_open_locked()
            self._check_after_input_locked()

    # -- focus / stacking verification ------------------------------------

    def _ancestors_locked(self, win):
        cur = int(win)
        for _ in range(64):
            yield cur
            if cur == self._root:
                return
            root_r = ctypes.c_ulong()
            parent = ctypes.c_ulong()
            children = ctypes.POINTER(ctypes.c_ulong)()
            n = ctypes.c_uint()
            _take_errors()
            ok = _XQueryTree(
                self._dpy,
                cur,
                ctypes.byref(root_r),
                ctypes.byref(parent),
                ctypes.byref(children),
                ctypes.byref(n),
            )
            errs = _take_errors()
            if children:
                try:
                    _XFree(ctypes.cast(children, ctypes.c_void_p))
                except Exception:
                    pass
            if not ok or errs or not parent.value:
                raise RuntimeError("unknown window ancestry")
            cur = int(parent.value)
        raise RuntimeError("window tree too deep")

    def _is_descendant_locked(self, win, ancestor):
        return ancestor in self._ancestors_locked(win)

    def _verify_focus_locked(self):
        if self.xid == self._root:
            return
        focus = ctypes.c_ulong()
        revert = ctypes.c_int()
        _take_errors()
        ok = _XGetInputFocus(self._dpy, ctypes.byref(focus), ctypes.byref(revert))
        errs = _take_errors()
        if not ok or errs:
            raise RuntimeError(f"cannot query input focus (X error {errs})")
        f = int(focus.value)
        if f == 0 or f == 1 or f == self._root:
            raise RuntimeError("target window does not have focus")
        if self._is_descendant_locked(f, self.xid):
            return f
        raise RuntimeError("target window does not have focus")

    def _deepest_window_at_locked(self, px, py):
        current = self._root
        cur_ox = 0
        cur_oy = 0
        for _ in range(64):
            root_r = ctypes.c_ulong()
            parent = ctypes.c_ulong()
            children = ctypes.POINTER(ctypes.c_ulong)()
            n = ctypes.c_uint()
            _take_errors()
            ok = _XQueryTree(
                self._dpy,
                current,
                ctypes.byref(root_r),
                ctypes.byref(parent),
                ctypes.byref(children),
                ctypes.byref(n),
            )
            errs = _take_errors()
            if not ok or errs:
                if children:
                    try:
                        _XFree(ctypes.cast(children, ctypes.c_void_p))
                    except Exception:
                        pass
                return current
            found = None
            try:
                count = int(n.value)
                for i in range(count - 1, -1, -1):
                    ch = int(children[i])
                    att = self._attrs_of_locked(ch, quiet=True)
                    if att is None or int(att.map_state) != _IS_VIEWABLE:
                        continue
                    bw = int(att.border_width)
                    bx = cur_ox + int(att.x)
                    by = cur_oy + int(att.y)
                    w = int(att.width) + 2 * bw
                    h = int(att.height) + 2 * bw
                    if bx <= px < bx + w and by <= py < by + h:
                        found = (ch, att, bw)
                        break
            finally:
                if children:
                    try:
                        _XFree(ctypes.cast(children, ctypes.c_void_p))
                    except Exception:
                        pass
            if found is None:
                return current
            ch, att, bw = found
            cur_ox = cur_ox + int(att.x) + bw
            cur_oy = cur_oy + int(att.y) + bw
            current = ch
        return current

    def _verify_topmost_locked(self, gx, gy, lx, ly):
        # Root capture includes its visible child windows. The atomic
        # full-frame comparison below checks the actual composited pixels.
        if self.xid == self._root:
            return
        px = gx + lx
        py = gy + ly
        leaf = self._deepest_window_at_locked(px, py)
        if leaf == self.xid or self._is_descendant_locked(leaf, self.xid):
            return
        raise RuntimeError("target window is not topmost at click point")

    # -- pointer restore / click ------------------------------------------

    def _restore_pointer_locked(self, pos):
        try:
            _XTestFakeMotionEvent(self._dpy, self._screen, int(pos[0]), int(pos[1]), 0)
            _XSync(self._dpy, 0)
        except Exception:
            try:
                _XWarpPointer(self._dpy, 0, self._root, 0, 0, 0, 0, int(pos[0]), int(pos[1]))
                _XSync(self._dpy, 0)
            except Exception:
                pass

    def _check_key_route(self, focus, codes, state):
        # Probe passive shortcuts before injection, while other clients are
        # frozen. Ungrab only our own temporary registrations.
        path = set(self._ancestors_locked(focus))
        px, py = self._query_pointer_locked()
        pointer_path = set(self._ancestors_locked(self._deepest_window_at_locked(px, py)))
        if focus in pointer_path:
            path.update(pointer_path)
        _take_errors()
        for win in path:
            for key in set(codes):
                _grab_key(self._dpy, key, state, win, 0, 1, 1)
                _ungrab_key(self._dpy, key, state, win)
        _XSync(self._dpy, 0)
        if _take_errors():
            raise RuntimeError("passive key grab conflict")

    def type_text(self, text, rect, expected):
        if not self._xtest or self.xid == self._root:
            raise RuntimeError("text requires a focused XTest window")
        codes = [_keycode(self._dpy, ord(ch)) for ch in text]
        for code, ch in zip(codes, text):
            sym, modifiers = ctypes.c_ulong(), ctypes.c_uint()
            if (not code or not _lookup(self._dpy, code, 0, ctypes.byref(modifiers), ctypes.byref(sym))
                    or sym.value != ord(ch)):
                raise RuntimeError("unsupported unmodified key mapping")
        for i, code in enumerate(codes):
            _XGrabServer(self._dpy)
            try:
                focus = self._verify_focus_locked()
                state = self._query_pointer_state_locked()[2]
                if state & ~16:
                    raise RuntimeError("modifier or button held")
                self._check_locked()
                if _grab_keyboard(self._dpy, self._root, 0, 1, 1, 0):
                    raise RuntimeError("keyboard already grabbed")
                _ungrab_keyboard(self._dpy, 0)
                self._check_key_route(focus, codes if i == 0 else [code], state)
                if not target_matches(self._capture_locked(rect), expected):
                    raise RuntimeError("text guard changed")
                self._check_locked()
                if self._query_pointer_state_locked()[2] != state:
                    raise RuntimeError("modifier state changed")
                mask = _block_term_signals()
                try:
                    if not _send_key(self._dpy, code, 1, 0) or not _send_key(self._dpy, code, 0, 0):
                        raise RuntimeError("XTest key failed")
                finally:
                    _restore_signal_mask(mask)
            finally:
                _XUngrabServer(self._dpy)
                _XSync(self._dpy, 0)

    def click(self, x, y, rect, expected):
        try:
            x = int(x)
            y = int(y)
            if len(rect) != 4:
                raise ValueError("rect must be (x, y, w, h)")
            rx, ry, rw, rh = (int(v) for v in rect)
        except ValueError:
            raise
        except Exception:
            raise ValueError("invalid click coordinates")
        exp = np.asarray(expected)
        if exp.dtype != np.uint8 or exp.ndim != 3 or exp.shape[2] != 3:
            raise ValueError("expected must be an HxWx3 uint8 BGR array")
        if rw <= 0 or rh <= 0 or exp.shape[0] != rh or exp.shape[1] != rw:
            raise ValueError("expected pixel shape does not match rect")
        exp = np.ascontiguousarray(exp)

        with _X_LOCK:
            self._ensure_open_locked()
            if not self._xtest:
                raise RuntimeError("XTest extension is not available")
            self._check_locked()

            saved = self._query_pointer_locked()
            grabbed = False
            moved = False
            button_down = False
            old_mask = None
            restore_error = None
            try:
                _take_errors()
                _XGrabServer(self._dpy)
                _XSync(self._dpy, 0)
                errs = _take_errors()
                if errs:
                    raise RuntimeError(f"cannot grab X server (X error {errs})")
                grabbed = True
                self._active_grabbed = True

                att = self._attrs_locked()
                if int(att.map_state) != _IS_VIEWABLE:
                    raise RuntimeError(f"target window 0x{self.xid:x} is not visible")
                gx, gy, ww, hh = self._geometry_from_attrs_locked(att)
                if not (0 <= x < ww and 0 <= y < hh):
                    raise RuntimeError(f"click point {(x, y)} outside window {ww}x{hh}")
                if rx < 0 or ry < 0 or rx + rw > ww or ry + rh > hh:
                    raise RuntimeError(f"target rect {(rx, ry, rw, rh)} outside current window {ww}x{hh}")

                self._verify_focus_locked()
                if (rx, ry, rw, rh) != (0, 0, ww, hh):
                    raise RuntimeError("window size changed before click")
                if _grab_pointer(self._dpy, self._root, 0, 0, 1, 1, 0, 0, 0):
                    raise RuntimeError("pointer already grabbed")
                _ungrab_pointer(self._dpy, 0)
                self._verify_topmost_locked(gx, gy, x, y)

                current = self._capture_locked((rx, ry, rw, rh))
                if not _frame_matches(current, exp, x - rx, y - ry):
                    raise RuntimeError("target pixels do not match expected image")

                # Content/focus/stacking cannot change from other clients while
                # the server is grabbed; still catch user pointer intervention.
                self._check_locked()
                _, _, pmask = self._query_pointer_state_locked()
                if pmask & 0x1FED:  # buttons and modifiers except CapsLock and NumLock
                    raise RuntimeError("modifier or mouse button held; refusing to click")

                tx = gx + x
                ty = gy + y

                # Critical section: mask termination signals so a pending
                # SIGTERM cannot raise between motion/button/restore.
                old_mask = _block_term_signals()
                moved = True
                self._pointer_dirty = True
                self._saved_pointer = saved

                _take_errors()
                _XTestFakeMotionEvent(self._dpy, self._screen, tx, ty, 0)
                _XSync(self._dpy, 0)
                errs = _take_errors()
                if errs:
                    raise RuntimeError(f"XTest motion failed (X error {errs})")
                pos = self._query_pointer_locked()
                if pos != (tx, ty):
                    raise RuntimeError(f"pointer did not reach target {(tx, ty)} (at {pos})")

                _take_errors()
                _XTestFakeButtonEvent(self._dpy, 1, 1, 0)
                button_down = True
                _XTestFakeButtonEvent(self._dpy, 1, 0, 0)
                button_down = False
                _XSync(self._dpy, 0)
                errs = _take_errors()
                if errs:
                    raise RuntimeError(f"XTest click failed (X error {errs})")

                # Restore the pointer immediately, still in the masked section.
                self._restore_pointer_locked(saved)
                moved = False
                pos = self._query_pointer_locked()
                if pos != saved:
                    self._restore_pointer_locked(saved)
                    pos = self._query_pointer_locked()
                if pos == saved:
                    self._pointer_dirty = False
                    self._pointer_ref = saved
                    self._track_pos = saved
                else:
                    restore_error = RuntimeError(f"pointer restore failed (at {pos}, wanted {saved})")
            finally:
                # Always release the button and restore the pointer.
                if button_down:
                    try:
                        _XTestFakeButtonEvent(self._dpy, 1, 0, 0)
                        _XSync(self._dpy, 0)
                    except Exception:
                        pass
                    button_down = False
                if moved or self._pointer_dirty:
                    try:
                        self._restore_pointer_locked(saved)
                        _XSync(self._dpy, 0)
                    except Exception:
                        pass
                    try:
                        pos = self._query_pointer_locked()
                        if pos == saved:
                            self._pointer_dirty = False
                        self._pointer_ref = saved
                        self._track_pos = saved
                    except Exception:
                        pass
                if moved or old_mask is not None or self._pointer_dirty:
                    # Discard the raw events generated by our own XTest input.
                    # A different sourceid (physical device) still counts.
                    try:
                        ignored = {self._xtest_sourceid} if self._xtest_sourceid is not None else None
                        reason = self._evaluate_raw_events_locked(
                            self._drain_raw_events_locked(), ignore_sources=ignored,
                        )
                        if reason:
                            self._latched_intervention(reason)
                            restore_error = restore_error or RuntimeError(self._intervention_reason)
                    except Exception as exc:
                        restore_error = restore_error or RuntimeError(f"pointer monitor failed: {exc}")
                if grabbed:
                    try:
                        _XUngrabServer(self._dpy)
                        _XSync(self._dpy, 0)
                    except Exception:
                        pass
                    self._active_grabbed = False
                    grabbed = False
                _take_errors()
                _restore_signal_mask(old_mask)

            if restore_error is not None:
                raise restore_error
            if self._intervened:
                raise RuntimeError(self._intervention_reason)
            return tx, ty
