"""Local JSON-lines OCR worker. Only coordinates, text and frame digests survive requests."""
import argparse
import asyncio
import ctypes
import hashlib
import json
import os
import re
import signal
import subprocess
import sys
import time
from contextlib import redirect_stdout
from dataclasses import dataclass
from pathlib import Path


class Stop(RuntimeError):
    pass


def command(*args):
    return subprocess.check_output(['xdotool', *args], stderr=subprocess.DEVNULL,
                                   timeout=3, text=True).strip()


def window(pattern):
    if not pattern:
        return 0
    try:
        ids = command('search', '--onlyvisible', '--name', '--', pattern).split()
    except subprocess.CalledProcessError:
        ids = []
    best = 0
    area = 9999
    for xid in ids:
        try:
            size = dict(line.split('=', 1) for line in command('getwindowgeometry', '--shell', xid).splitlines())
        except subprocess.CalledProcessError:
            continue
        pixels = int(size['WIDTH']) * int(size['HEIGHT'])
        if pixels > area:
            area, best = pixels, int(xid)
    return best or None


def normal(value):
    return ''.join(value.split()).casefold()


def region(roi, width, height):
    x, y = roi['x'], roi['y']
    return x, y, min(width-x, roi['width']), min(height-y, roi['height'])


@dataclass(frozen=True)
class Target:
    """Window-relative text or a previously observed local BGR patch, never sent over JSON."""
    rect: tuple
    expected: object

    def crop(self, frame):
        x, y, w, h = self.rect
        return frame[y:y+h, x:x+w]

    def validate(self, width, height):
        import numpy as np
        x, y, w, h = self.rect
        if not (all(type(v) is int for v in self.rect) and min(x, y) >= 0
                and min(w, h) >= 8 and x+w <= width and y+h <= height):
            raise ValueError('invalid target region')
        if isinstance(self.expected, str):
            if not normal(self.expected):
                raise ValueError('empty target')
        elif (not isinstance(self.expected, np.ndarray) or self.expected.dtype != np.uint8
              or self.expected.shape != (h, w, 3) or self.expected.mean(axis=2).std() < 10):
            raise ValueError('expected distinctive BGR patch matching region')


def load_image(path):
    import cv2
    try:
        if Path(path).is_file():
            image = cv2.imread(path, cv2.IMREAD_COLOR)
            if image is not None:
                return image
    except (OSError, cv2.error):
        pass
    raise ValueError('expected a readable local image file')


def template_hits(frame, template, threshold, x=0, y=0):
    import cv2
    import numpy as np
    h, w = template.shape[:2]
    if h > frame.shape[0] or w > frame.shape[1]:
        raise ValueError('template larger than search region')
    scores = cv2.matchTemplate(frame, template, cv2.TM_CCOEFF_NORMED)
    # Keep local maxima, then suppress nearby peaks in descending score order.
    ys, xs = np.nonzero((scores >= threshold) & (scores == cv2.dilate(scores, None)))
    hits = []
    for i in np.argsort(-scores[ys, xs], kind='stable'):
        row, col = int(ys[i]), int(xs[i])
        score = float(scores[row, col])
        if score < threshold:
            continue
        hits.append((y+row+h//2, x+col+w//2, score, 'template'))
        scores[max(0, row-h//2):row+h//2+1, max(0, col-w//2):col+w//2+1] = -1
    return sorted(hits)


def wait_change(screen, xid, pattern, roi, deadline):
    from screen_x11 import target_matches
    geometry = screen.geometry()
    rect = region(roi, *geometry[2:]) if roi else (0, 0, *geometry[2:])
    if min(rect[2:]) <= 0:
        raise ValueError('invalid change region')

    def check_target():
        screen.check()
        if screen.geometry() != geometry or (xid and (
                command('getwindowfocus') != str(xid) or window(pattern) != xid)):
            raise Stop('focus or target changed')

    check_target()
    baseline = screen.capture(rect)
    while time.monotonic() < deadline:
        time.sleep(min(.025, max(0, deadline-time.monotonic())))
        check_target()
        if time.monotonic() >= deadline:
            break
        current = screen.capture(rect)
        if not target_matches(current, baseline):
            check_target()
            if time.monotonic() < deadline:
                return
    raise Stop('change timeout')


@dataclass(frozen=True)
class BoundStep:
    target: Target
    action: str = 'verify'
    guard: Target | None = None
    text: str = ''


class Reader:
    def __init__(self, models):
        self.models = models
        self.engine = None
        self.last = {}

    def read(self, pixels, x=0, y=0):
        if self.engine is None:
            from rapidocr_onnxruntime import RapidOCR
            self.engine = RapidOCR(
                rec_model_path=str(self.models / 'korean_PP-OCRv5_rec_mobile.onnx'),
                rec_keys_path=str(self.models / 'ppocrv5_korean_dict.txt'),
                intra_op_num_threads=2, inter_op_num_threads=1)
        result, _ = self.engine(pixels)
        boxes = []
        for points, text, score in result or []:
            cx = x + int(sum(p[0] for p in points) / 4)
            cy = y + int(sum(p[1] for p in points) / 4)
            boxes.append((cy, cx, float(score), text))
        return sorted(boxes)

    def read_region(self, pixels, x, y):
        h, w = pixels.shape[:2]
        scale = 3 if h < 48 and w < 512 else 1
        if scale > 1:
            import cv2
            pixels = cv2.resize(pixels, None, fx=scale, fy=scale, interpolation=cv2.INTER_CUBIC)
        return [(y+cy//scale, x+cx//scale, s, t) for cy, cx, s, t in self.read(pixels)]

    def match_target(self, target, pixels):
        from screen_x11 import target_matches
        x, y, w, h = target.rect
        if not isinstance(target.expected, str):
            return (x+w//2, y+h//2) if target_matches(pixels, target.expected) else None
        hits = [(cx, cy, score) for cy, cx, score, text in self.read_region(pixels, x, y)
                if text == target.expected and x <= cx < x+w and y <= cy < y+h]
        if len(hits) > 1:
            raise Stop('ambiguous target in region')
        if hits and hits[0][2] >= .90:
            return hits[0][:2]
        return None

    async def run_bound(self, computer, win, steps, timeout_ms=2000, *, identity):
        """One in-process eval batch. Only computer owns takeover and input restoration."""
        from screen_x11 import Screen, target_matches
        if not win.pid or not 1 <= len(steps) <= 16 or steps[-1].action != 'verify':
            raise ValueError('need a bound PID and 1-16 steps ending in verification')
        if not 1 <= timeout_ms <= 30000:
            raise ValueError('invalid step timeout')
        geometry = tuple(win.bounds[k] for k in ('x', 'y', 'width', 'height'))
        identity.validate(*geometry[2:])
        for i, step in enumerate(steps):
            step.target.validate(*geometry[2:])
            if step.guard:
                step.guard.validate(*geometry[2:])
            if step.action == 'type':
                if (not step.guard or isinstance(step.guard.expected, str)
                        or not isinstance(step.target.expected, str)
                        or not re.fullmatch('[a-z0-9 ]{1,64}', step.text)):
                    raise ValueError('typing needs exact text, a field guard and safe input')
                follow = steps[i+1]
                if not any(t.rect == step.guard.rect and t.expected == step.text
                           for t in (follow.target, follow.guard) if t and isinstance(t.expected, str)):
                    raise ValueError('next step must check typed text in the guarded field')
            elif step.action not in ('left', 'right', 'verify') or step.text:
                raise ValueError('invalid bound action')
        original = await computer.focusedWindow()
        if not original:
            raise Stop('no original focus')
        timings = []
        with Screen(int(win.id), True) as screen:
            for index, step in enumerate(steps):
                start = time.monotonic()
                deadline = start + timeout_ms/1000
                targets = [step.target, identity]
                if step.guard:
                    targets.append(step.guard)
                full = (0, 0, *geometry[2:])
                while time.monotonic() < deadline:
                    screen.check()
                    frame = screen.capture(full)
                    points = [self.match_target(t, t.crop(frame)) for t in targets]
                    if not points[1]:
                        raise Stop(f'step {index+1}: identity changed')
                    if all(points):
                        if step.action == 'type':
                            readback = Target(step.guard.rect, step.text)
                            if self.match_target(readback, readback.crop(frame)):
                                raise Stop(f'step {index+1}: text already present')
                        current = await computer.window(win.id)
                        focus = await computer.focusedWindow()
                        if (not focus or focus.id != original.id or current.pid != win.pid
                                or current.title != win.title or screen.geometry() != geometry):
                            raise Stop(f'step {index+1}: focus or target changed')
                        # Compare all guards from a single fresh frame after OCR and focus checks.
                        fresh = screen.capture(full)
                        if all(target_matches(t.crop(fresh), t.crop(frame)) for t in targets):
                            break
                    # The dialog may still be animating. Repeat observations only.
                    await asyncio.sleep(.04)
                screen.check()
                if time.monotonic() >= deadline:
                    raise Stop(f'step {index+1}: verification timeout')
                if step.action != 'verify':
                    if step.action == 'type':
                        await win.type(step.text)
                    else:
                        await win.click(*points[0], button=step.action)
                    screen.check_after_input()
                timings.append(round((time.monotonic()-start)*1000))
        return timings

    def locate(self, screen, xid, step, roi, template=None, cache=None):
        _, _, width, height = screen.geometry()
        full = (0, 0, width, height)
        want = normal(step.get('click') or step.get('find') or step.get('verify') or '')

        # Keep separate slots: a failed ROI falls back to full on every poll.
        # Template results live for only this step, bound to its image and threshold.
        if template is None:
            cache = self.last
        elif cache is None:
            cache = {}
        regions = [('full', full)]
        if roi and 'click' not in step and 'clickTemplate' not in step:
            rect = region(roi, width, height)
            if min(rect[2:]) > 0 or template is not None:
                regions.insert(0, ('roi', rect))
        for source, rect in regions:
            x, y, w, h = rect
            if template is not None and (template.shape[0] > h or template.shape[1] > w):
                raise ValueError('template larger than search region')
            pixels = screen.capture(rect)
            key = (xid, rect, hashlib.sha256(pixels).digest())
            if source in cache and cache[source][0] == key:
                boxes = cache[source][1]
                label = 'roi-cache' if source == 'roi' else 'cache'
            else:
                if template is not None:
                    boxes = template_hits(pixels, template, step.get('threshold', .90), x, y)
                elif source == 'roi':
                    boxes = self.read_region(pixels, x, y)
                else:
                    boxes = self.read(pixels)
                cache[source] = key, boxes
                label = source
            hits = boxes if not want else [box for box in boxes if want in normal(box[3])]
            if hits or source == 'full':
                return hits, label, pixels

    def run(self, request, lines, progress):
        steps = request.get('steps') or [request]
        clicking = 'steps' in request or 'click' in request or 'clickTemplate' in request
        png = request.get('png')
        pattern = request.get('window')
        if png and (clicking or not Path(png).is_file()):
            raise ValueError('expected a readable static image; input is disabled')
        templates = {}
        for i, step in enumerate(steps):
            path = step.get('findTemplate') or step.get('verifyTemplate') or step.get('clickTemplate')
            if path:
                progress['failedStep'] = i
                image = load_image(path)
                h, w = image.shape[:2]
                Target((0, 0, w, h), image).validate(w, h)
                templates[i] = image
        progress.clear()
        if png:
            if templates:
                hits = template_hits(load_image(png), templates[0], request.get('threshold', .90))
            else:
                hits = [b for b in self.read(png) if normal(request.get('find', '')) in normal(b[3])]
            lines.extend(format_hits(hits, 0, 0))
            return 0 if hits else 3

        from screen_x11 import Screen
        xid = window(pattern)
        if xid is None:
            raise ValueError('no visible window matches')
        with Screen(xid, clicking) as screen:
            for i, step in enumerate(steps):
                progress['failedStep'] = i
                screen.check()
                start = time.monotonic()
                if 'waitMs' in step:
                    deadline = start + step['waitMs']/1000
                    while time.monotonic() < deadline:
                        screen.check()
                        time.sleep(min(0.01, max(0, deadline-time.monotonic())))
                    lines.append(f'step {i+1}: waited {step["waitMs"]}ms')
                    continue
                roi = step.get('roi', request.get('roi'))
                if step.get('waitChange'):
                    try:
                        wait_change(screen, xid, pattern, roi, start + step.get('timeoutMs', 5000)/1000)
                    except (RuntimeError, subprocess.SubprocessError) as exc:
                        raise Stop(str(exc)) from exc
                    lines.append(f'step {i+1}: changed {round((time.monotonic()-start)*1000)}ms')
                    continue
                click = 'click' in step or 'clickTemplate' in step
                if click and xid and window(pattern) != xid:
                    raise Stop('target window changed')
                if click and xid and command('getwindowfocus') != str(xid):
                    command('windowactivate', '--sync', str(xid))
                    screen.check()
                cache = {}
                deadline = start + step['timeoutMs']/1000 if 'timeoutMs' in step else None
                while True:
                    if deadline is not None and time.monotonic() >= deadline:
                        raise Stop('verification timeout')
                    hits, source, frame = self.locate(screen, xid, step, roi, templates.get(i), cache)
                    screen.check()
                    if deadline is not None and time.monotonic() >= deadline:
                        raise Stop('verification timeout')
                    if hits or deadline is None:
                        break
                    time.sleep(max(0, min(0.04, deadline - time.monotonic())))
                    screen.check()
                gx, gy, width, height = screen.geometry()
                if 'steps' in request:
                    lines.append(f'step {i+1}: {source} {round((time.monotonic()-start)*1000)}ms')
                lines.extend(format_hits(hits, gx, gy))
                if not hits:
                    return 3
                if 'type' in step:
                    if not pattern or source not in ('roi', 'roi-cache') or len(hits) != 1 or normal(hits[0][3]) != normal(step['verify']):
                        raise Stop('typing requires one exact guard inside roi')
                    if window(pattern) != xid:
                        raise Stop('target window changed')
                    if deadline is not None and time.monotonic() >= deadline:
                        raise Stop('verification timeout')
                    try:
                        screen.type_text(step['type'], region(roi, width, height), frame)
                    except RuntimeError as exc:
                        raise Stop(str(exc)) from exc
                    lines.append(f'step {i+1}: keys sent, verify delivery')
                if click:
                    if len(hits) > 1 and 'nth' not in step:
                        raise Stop('ambiguous: multiple matches; specify nth')
                    nth = step.get('nth', 1)
                    if not 1 <= nth <= len(hits):
                        raise Stop('nth outside matches')
                    y, x, _, _ = hits[nth-1]
                    if frame.shape[:2] != (height, width) or window(pattern) != xid:
                        raise Stop('target window changed')
                    screen.check()
                    try:
                        tx, ty = screen.click(x, y, (0, 0, width, height), frame)
                    except RuntimeError as exc:
                        raise Stop(str(exc)) from exc
                    lines.append(f'clicked {tx} {ty}')
                del frame
            screen.check()
        return 0


def format_hits(hits, gx, gy):
    for y, x, score, text in hits:
        yield f'{x+gx} {y+gy} {score:.2f} {text}'


def execute(reader, request):
    lines = []
    meta = {}
    try:
        code = reader.run(request, lines, meta)
        error = ''
        if code == 3:
            failed = request['steps'][meta['failedStep']] if 'steps' in request else request
            error = 'no template matches' if any(k.endswith('Template') for k in failed) else 'no text matches'
    except Exception as exc:
        code = 2 if isinstance(exc, ValueError) else 4
        if isinstance(exc, Stop) or 'intervention' in str(exc):
            code = 5
        error = str(exc)
    if code and 'steps' in request:
        error = f'step {meta.get("failedStep", 0)+1}: {error}'
    return dict(code=code, stdout='\n'.join(lines), stderr=error, **(meta if code else {}))


def terminate(*_):
    raise SystemExit(1)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--models', type=Path, required=True)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--worker', action='store_true')
    mode.add_argument('--png')
    parser.add_argument('--find', default='')
    args = parser.parse_args()
    reader = Reader(args.models)
    if args.png is not None:
        response = execute(reader, {'png': args.png, 'find': args.find})
        print(response['stdout'])
        if response['stderr']:
            print(response['stderr'], file=sys.stderr)
        sys.exit(response['code'])
    parent = os.getppid()
    signal.signal(signal.SIGTERM, terminate)
    if ctypes.CDLL(None).prctl(1, signal.SIGTERM, 0, 0, 0) or os.getppid() != parent or parent == 1:
        sys.exit('cannot bind worker to parent')
    for line in sys.stdin:
        with redirect_stdout(sys.stderr):
            response = execute(reader, json.loads(line))
        print(json.dumps(response, ensure_ascii=False), flush=True)


if __name__ == '__main__':
    main()
