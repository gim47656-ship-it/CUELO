"""Local JSON-lines OCR worker. Only coordinates, text and frame digests survive requests."""
import argparse
import ctypes
import hashlib
import json
import os
import signal
import subprocess
import sys
import time
from contextlib import redirect_stdout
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


class Reader:
    def __init__(self, models):
        self.models = models
        self.engine = None
        self.last = None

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

    def locate(self, screen, xid, step, roi):
        _, _, width, height = screen.geometry()
        full = (0, 0, width, height)
        want = normal(step.get('click') or step.get('find') or step.get('verify') or '')

        def matches(boxes):
            return [box for box in boxes if want in normal(box[3])]

        # A partial match can never establish uniqueness for input.
        if roi and 'click' not in step:
            x, y, w, h = region(roi, width, height)
            if w > 0 and h > 0:
                pixels = screen.capture((x, y, w, h))
                original = pixels
                scale = 3 if h < 48 and w < 512 else 1
                if scale > 1:
                    import cv2
                    pixels = cv2.resize(pixels, None, fx=scale, fy=scale, interpolation=cv2.INTER_CUBIC)
                hits = [(y+cy//scale, x+cx//scale, s, t) for cy, cx, s, t in matches(self.read(pixels))]
                if hits:
                    return hits, 'roi', original
        pixels = screen.capture(full)
        key = (xid, full, hashlib.sha256(pixels).digest())
        if self.last and key == self.last[0] and matches(self.last[1]):
            boxes, source = self.last[1], 'cache'
        else:
            boxes, source = self.read(pixels), 'full'
            self.last = key, boxes
        return matches(boxes), source, pixels

    def run(self, request, lines, progress):
        steps = request.get('steps') or [request]
        clicking = 'steps' in request or 'click' in request
        png = request.get('png')
        pattern = request.get('window')
        if png:
            if clicking or 'steps' in request or not Path(png).is_file():
                raise ValueError('expected a readable static image; input is disabled')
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
                click = 'click' in step
                if click and xid and window(pattern) != xid:
                    raise Stop('target window changed')
                if click and xid and command('getwindowfocus') != str(xid):
                    command('windowactivate', '--sync', str(xid))
                    screen.check()
                roi = step.get('roi', request.get('roi'))
                deadline = start + step['timeoutMs']/1000 if 'timeoutMs' in step else None
                while True:
                    if deadline is not None and time.monotonic() >= deadline:
                        raise Stop('verification timeout')
                    hits, source, frame = self.locate(screen, xid, step, roi)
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
                    if not pattern or source != 'roi' or len(hits) != 1 or normal(hits[0][3]) != normal(step['verify']):
                        raise Stop('typing requires one exact guard inside roi')
                    if window(pattern) != xid:
                        raise Stop('target window changed')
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
        error = 'no text matches' if code == 3 else ''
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
