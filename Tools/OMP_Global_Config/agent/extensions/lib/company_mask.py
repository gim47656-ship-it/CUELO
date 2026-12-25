"""Paint over company details in one picture before it leaves this PC. JSON on stdin, one JSON object on stdout."""
import base64
import io
import json
import os
import re
import sys
import unicodedata
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field

try:
    import cv2
    import numpy as np
    from PIL import Image, ImageOps
except Exception as error:
    print(json.dumps({'error': f'{type(error).__name__}: {error}'}))
    sys.exit(1)

TILE, MARGIN = 1280, 64
READ_PIXELS = 14e6  # text is located at no more than this size; it is always recognized at full size
PAINT = (128, 128, 128)

# Title-block labels. 'strong' and drafting ones tell a drawing from an ordinary form or app window.
LABELS = {
    'PERSON': '설계자 설계 제도자 제도 작성자 작성 검토자 검토 검도 승인자 승인 확인자 확인 담당자 담당 결재 성명 서명 DRAWNBY DRAWN DRN '
              'DESIGNEDBY DESIGNED DESIGNER CHECKEDBY CHECKED CHKD CHK APPROVEDBY APPROVED APPROVAL APPD ENGINEER SIGNATURE SIGN',
    'COMPANY': '회사명 회사 업체명 업체 고객사명 고객사 고객명 고객 발주처 납품처 수요처 거래처 상호 제작사 주소 CUSTOMERNAME CUSTOMER '
               'CLIENTNAME CLIENT COMPANYNAME COMPANY SUPPLIER VENDOR MANUFACTURER ADDRESS HOMEPAGE',
    'PHONE': '전화번호 전화 연락처 팩스 휴대폰 TEL PHONE MOBILE FAX',
    'EMAIL': '이메일 메일 E-MAIL EMAIL MAIL',
    'strong': '척도 축척 도면번호 도번 도면명 도명 각법 투상법 투상 일반공차 SCALE DWGNO DRAWINGNO DRAWINGNUMBER DWGNUMBER DWGNAME DWGTITLE '
              'DRAWINGTITLE TITLE PROJECTION TOLERANCES TOLERANCE SHEETNO SHEET',
    'tech': '재질 품명 품번 수량 단위 날짜 일자 작성일 규격 열처리 표면처리 중량 비고 공차 번호 개정 MATERIAL MATL PARTNO PARTNAME QTY REVISION '
            'REV UNITS UNIT DATE SIZE HEATTREATMENT FINISH WEIGHT REMARKS REMARK NAME PROJECT CODE NO',
}
GENERIC = {'SCALE', 'TITLE', 'SHEET', 'SHEETNO'}  # settings windows use these too
DRAFTING = set('설계자 설계 제도자 제도 DRAWNBY DRAWN DRN DESIGNEDBY DESIGNED'.split())
KIND_OF = {label: kind for kind, labels in LABELS.items() for label in labels.split()}
LABEL = re.compile('(' + '|'.join(r'[\s.]*'.join(map(re.escape, label)) for label in sorted(KIND_OF, key=len, reverse=True))
                   + r')(?=$|[\s:：./()|])[\s:：./()|]*', re.I)
DATE = re.compile(r"(?:19|20|')?\d{2}\s?[-./년]\s?\d{1,2}\s?[-./월]\s?\d{1,2}일?")
COMPANY = re.compile(r'[(\[（]\s*[주쥐추株]\s*[)\]）]|[㈜㈱]|주식회사|유한회사|\bCO\s?[.,]+\s*L|\b(?:LTD|INC|CORP|LLC|GMBH)\b|\bCORPORATION\b'
                     r'|www\.|[가-힣]{2,}(?:로|길)\s?\d|[가-힣]+[시군구]\s[가-힣]+[구동읍면로길]\b|\b[A-Z]+-(?:ro|gil|gu|si|dong)\b', re.I)
CONTACT = {'PHONE': re.compile(r'(?<!\d)(?:\+82[-. ]?|0)\d{1,2}[-. )]{1,2}\d{3,4}[-. ]\d{4}(?!\d)'),
           'EMAIL': re.compile(r'[\w.+-]+\s?@\s?[\w-]+(?:\.[\w-]+)+')}
LOOKALIKE = str.maketrans('OQILZSBG|!', '0011258611')


@dataclass
class Text:
    text: str
    boxes: np.ndarray  # one box per character
    score: float
    quads: list
    turn: int = 0  # quarter turns from upright

    @property
    def box(self):
        return union(self.boxes)

    @property
    def height(self):
        return self.box[3] - self.box[1]

    def part(self, start, end):
        return Text(self.text[start:end], self.boxes[start:end], self.score, self.quads, self.turn)


@dataclass
class Found:
    boxes: list = field(default_factory=list)
    reasons: list = field(default_factory=list)

    def hide(self, kind, box):
        self.boxes.append((kind, [float(v) for v in box]))

    def review(self, reason):
        if reason not in self.reasons:
            self.reasons.append(reason)


def union(boxes):
    boxes = np.asarray(boxes)
    return [*boxes[:, :2].min(axis=0), *boxes[:, 2:].max(axis=0)]


class Reader:
    def __init__(self, models):
        from rapidocr_onnxruntime import RapidOCR
        self.engine = RapidOCR(rec_model_path=os.path.join(models, 'korean_PP-OCRv5_rec_mobile.onnx'),
                               rec_keys_path=os.path.join(models, 'ppocrv5_korean_dict.txt'),
                               intra_op_num_threads=2, inter_op_num_threads=1)
        self.engine.text_det.postprocess_op.max_candidates = 6000

    def locate(self, pixels):
        """Text quads. The network runs per tile and its maps are stitched, so no line is cut at a tile edge."""
        detector = self.engine.text_det
        prepare = detector.get_preprocess(TILE)
        height, width = (max(64, -(-side // 32) * 32) for side in pixels.shape[:2])
        padded = cv2.copyMakeBorder(pixels, 0, height - pixels.shape[0], 0, width - pixels.shape[1], cv2.BORDER_REPLICATE)
        heat = np.zeros((1, 1, height, width), np.float32)

        def run(corner):
            y, x = corner
            top, left = max(0, y - MARGIN), max(0, x - MARGIN)
            tile = padded[top:y + TILE + MARGIN, left:x + TILE + MARGIN]
            if np.ptp(tile[::2, ::2]) < 24:
                return
            data = prepare.permute(prepare.normalize(tile))[None].astype(np.float32)
            part = detector.infer(data)[0][0, 0][y - top:, x - left:][:TILE, :TILE]
            heat[0, 0, y:y + part.shape[0], x:x + part.shape[1]] = part
        with ThreadPoolExecutor(3) as pool:
            list(pool.map(run, [(y, x) for y in range(0, height, TILE) for x in range(0, width, TILE)]))
        quads, _ = detector.postprocess_op(heat, (height, width))
        return detector.filter_tag_det_res(quads, pixels.shape[:2])

    def recognize(self, pixels, quads):
        if not len(quads):
            return []
        crops = self.engine.get_crop_img_list(pixels, [np.asarray(quad, np.float32) for quad in quads])
        return [as_text(quad, row) for quad, row in zip(quads, self.engine.text_rec(crops, True)[0])]

    def read(self, pixels, scale):
        """Every line in the picture, sideways and upside-down ones included."""
        small = pixels if scale == 1 else cv2.resize(pixels, None, fx=scale, fy=scale,
                                                    interpolation=cv2.INTER_AREA if scale < 1 else cv2.INTER_CUBIC)
        quads, turns = [], []
        for quad in self.locate(small):
            quad = np.asarray(quad, np.float32) / scale
            tall = np.linalg.norm(quad[0] - quad[3]) >= 1.5 * np.linalg.norm(quad[0] - quad[1])
            quads.append(np.roll(quad, -1, axis=0) if tall else quad)
            turns.append(1 if tall else 0)
        texts = self.recognize(pixels, quads)
        again = [i for i, text in enumerate(texts) if turns[i] or text.score < .7]
        for i, other in zip(again, self.recognize(pixels, [np.roll(quads[i], 2, axis=0) for i in again])):
            if other.score > texts[i].score + .05:
                texts[i] = other
                turns[i] += 2
        for text, turn in zip(texts, turns):
            text.turn = turn
        return [text for text in texts if text.text.strip()]


def as_text(quad, row):
    """Character boxes along a quad whose first side is the reading direction."""
    text, score, (columns, _, groups, *_) = row
    centers = np.array([column for group in groups for column in group], float)
    centers = np.clip((centers + .5) / max(columns, 1), 0, 1)
    middle = (centers[1:] + centers[:-1]) / 2
    starts, ends = np.r_[0, middle], np.r_[middle, 1]
    top, bottom = quad[1] - quad[0], quad[2] - quad[3]
    corners = np.stack([quad[0] + np.outer(starts, top), quad[0] + np.outer(ends, top),
                        quad[3] + np.outer(starts, bottom), quad[3] + np.outer(ends, bottom)]) if len(centers) else np.zeros((4, 0, 2))
    return Text(text, np.concatenate([corners.min(axis=0), corners.max(axis=0)], axis=1), score, [quad])


def join(texts, gap):
    """Neighbouring pieces of one row as one text; a detector often splits spaced-out words."""
    rows = []
    for text in sorted((t for t in texts if t.turn == 0), key=lambda t: t.box[0]):
        x0, y0, _, y1 = text.box
        for row in rows:
            rx1, ry0, ry1 = row.boxes[-1][2], row.boxes[-1][1], row.boxes[-1][3]
            tall = max(y1 - y0, ry1 - ry0)
            if -tall / 2 <= x0 - rx1 <= gap * tall and min(y1, ry1) - max(y0, ry0) > .6 * tall:
                row.text += ' ' + text.text
                row.boxes = np.concatenate([row.boxes, [[rx1, y0, max(rx1, x0), y1]], text.boxes])
                row.quads = row.quads + text.quads
                break
        else:
            rows.append(text.part(0, None))
    return rows


def units(text):
    """Comparable pieces of a text (Hangul letters, look-alike Latin merged) and the character each came from."""
    pieces = [(piece, i) for i, char in enumerate(text) if char.isalnum() or char in '|!'
              for piece in unicodedata.normalize('NFD', unicodedata.normalize('NFKC', char).upper().translate(LOOKALIKE))]
    return [ord(piece) for piece, _ in pieces], [i for _, i in pieces]


def find_words(texts, words):
    """(text, start, end) for each registered word, allowing the slips OCR makes in longer words."""
    stream, owner = [], []
    for n, text in enumerate(texts):
        codes, index = units(text.text)
        stream += codes + [0] * 3
        owner += [(n, i) for i in index] + [None] * 3
    size, cost = len(stream) + 1, 1 << 32
    stream, steps, hits = np.array(stream, np.int64), np.arange(size) * cost, []
    for word in words:
        needle = units(word)[0]
        weight = sum(2 if '가' <= char <= '힣' else 1 for char in word if char.isalnum())
        allowed = 0 if weight < 6 else 1 if weight < 10 else 2
        if not needle:
            continue
        # Approximate substring search. A cell holds edits * cost + (size - start), so the start travels along.
        cells = size - np.arange(size)
        for code in needle:
            step = cells + cost
            step[1:] = np.minimum(step[1:], cells[:-1] + np.where(stream == code, 0, cost))
            cells = np.minimum.accumulate(step - steps) + steps
        ends = np.flatnonzero(cells // cost <= allowed)
        used = np.zeros(size, bool)
        for end in ends[np.argsort(cells[ends], kind='stable')]:
            start = size - int(cells[end] % cost)
            if end <= start or used[start:end].any() or None in owner[start:end]:
                continue
            (n, first), (_, last) = owner[start], owner[end - 1]
            if bounded(texts[n].text, first, last + 1, word, cells[end] >= cost):
                used[start:end] = True
                hits.append((texts[n], first, last + 1))
    return hits


def bounded(text, start, end, word, slipped):
    """Loose matches count only as whole words, so 'LG' stays out of 'ALGORITHM' and '가온' out of '추가 온도'."""
    def letters(value):
        return sum(char.isalpha() for char in value)
    if letters(text[start:end]) * (1 if len(word) <= 3 else 2) < letters(word):
        return False  # digits that merely look like the word: 16 is not LG

    def solid(char):
        return char.isascii() and char.isalnum() if word.isascii() else char.isalnum()
    spaced = text[start:end].count(' ') > word.count(' ')
    if not (spaced or word.isascii() and (slipped or len(word) <= 3)):
        return True
    return not (start and solid(text[start - 1])) and not (word.isascii() and end < len(text) and solid(text[end]))


def find_patterns(texts, patterns):
    hits = []
    for text in texts:
        keep = [i for i, char in enumerate(text.text)
                if char != ' ' or not re.search(r'[@.-]', text.text[max(0, i - 1):i + 2])]
        value = ''.join(text.text[i] for i in keep)
        digits = re.sub(r'(?<=[\d-])[OoIl]|[OoIl](?=[\d-])', lambda m: '0' if m[0] in 'Oo' else '1', value)
        for kind, pattern in patterns.items():
            for view, index in ((text.text, range(len(text.text))), (value, keep), (digits, keep)):
                hits += [(kind, text, index[match.start()], index[match.end() - 1] + 1)
                         for match in pattern.finditer(view) if match.end() > match.start()]
    return hits


def stacked(rows):
    """A row and the one right under it, for a name broken over two lines."""
    for upper in rows:
        ux0, _, ux1, uy1 = upper.box
        for lower in rows:
            lx0, ly0, lx1, _ = lower.box
            if lower is not upper and -.5 * upper.height < ly0 - uy1 < .8 * upper.height and min(ux1, lx1) > max(ux0, lx0):
                yield Text(f'{upper.text} {lower.text}', np.concatenate([upper.boxes, lower.boxes[:1], lower.boxes]),
                           min(upper.score, lower.score), upper.quads + lower.quads)


def find_listed(texts, words, patterns):
    """Registered words and patterns, wherever they are: (kind, [boxes], text)."""
    texts = [text for text in texts if text.text]
    turned = [text for text in texts if text.turn]
    near, wide = turned + join(texts, .8), turned + join(texts, 2.5)
    hits = [('COMPANY', text, a, b) for text, a, b in find_words(wide + list(stacked(near)), words)] if words else []
    return [(kind, line_boxes(text.boxes[a:b]), text) for kind, text, a, b in hits + find_patterns(near, patterns)]


def line_boxes(boxes):
    """One box per line, padded a little because a character position is an estimate."""
    breaks = [i for i in range(1, len(boxes)) if boxes[i][1] >= boxes[i - 1][3] - 2 or boxes[i][2] <= boxes[i - 1][0]]
    for part in np.split(np.asarray(boxes), breaks):
        x0, y0, x1, y1 = union(part)
        pad = .1 * min(x1 - x0, y1 - y0) + 1
        yield [x0 - pad, y0 - pad, x1 + pad, y1 + pad]


def label_of(text):
    """(kind, where the value starts) when a text begins with a title-block label."""
    kind, position = None, 0
    while match := LABEL.match(text, position):
        kind = kind or KIND_OF[re.sub(r'[\s.]', '', match[1]).upper()]
        position = match.end()
    return kind, position


def title_blocks(texts, found):
    """Groups of labels that belong to a drawing title block."""
    groups = []
    for text in texts:
        kind, end = label_of(text.text)
        if kind is None or text.turn or (end < len(text.text) and not re.search('[:：]', text.text[:end])):
            continue
        x0, y0, x1, y1 = text.box
        reach = np.array([x0 - 25 * text.height, y0 - 8 * text.height, x1 + 25 * text.height, y1 + 8 * text.height])
        near = [g for g in groups if any(b[0] < reach[2] and b[2] > reach[0] and b[1] < reach[3] and b[3] > reach[1] for b in g['boxes'])]
        merged = {'boxes': [text.box], 'labels': {(kind, re.sub(r'[\W_]', '', text.text[:end]).upper())}, 'heights': [text.height]}
        for group in near:
            groups.remove(group)
            merged = {'boxes': merged['boxes'] + group['boxes'], 'labels': merged['labels'] | group['labels'],
                      'heights': merged['heights'] + group['heights']}
        groups.append(merged)
    for group in groups:
        kinds = [kind for kind, _ in group['labels']]
        strong, owners = kinds.count('strong'), kinds.count('PERSON') + kinds.count('COMPANY')
        drafting = sum(name in DRAFTING for _, name in group['labels'])
        sure = drafting or any(kind == 'strong' and name not in GENERIC for kind, name in group['labels'])
        if len(kinds) >= 3 and (sure and strong + drafting >= 2 or (sure or strong >= 2) and owners >= 2 and 'tech' in kinds):
            yield union(group['boxes']), float(np.median(group['heights']))
        elif owners and (sure or strong >= 3) or kinds.count('PERSON') >= 4:
            found.review('possible title block or approval box')


class Block:
    """The ruled cells around one group of labels, in coordinates of the cropped region."""

    def __init__(self, pixels, texts, labels_box, h, found):
        self.pixels, self.h, self.found = pixels, h, found
        self.ids, self.boxes = self.ruled_cells(np.array(labels_box))
        # Text beside the block is a drawing note; without rules the block reaches as far as its values can.
        area = np.array(labels_box) + np.array([-1, -1, 1, 1] if self.boxes else [-1, -4, 15, 4]) * h
        self.texts = [part for text in texts for part in self.split(text) if part.cell or overlaps(part.box, area)]
        self.labels = {id(text): label_of(text.text) for text in self.texts}
        self.done = set()

    def ruled_cells(self, labels_box):
        gray = cv2.cvtColor(self.pixels, cv2.COLOR_BGR2GRAY)
        if np.median(gray) < 110:
            gray = 255 - gray
        ink = cv2.adaptiveThreshold(gray, 255, cv2.ADAPTIVE_THRESH_MEAN_C, cv2.THRESH_BINARY_INV, 31, 12)
        reach, gap = max(20, int(1.6 * self.h)), max(3, int(.3 * self.h))
        rules = np.zeros_like(ink)
        for size, close in (((reach, 1), (gap, 1)), ((1, reach), (1, gap))):
            lines = cv2.morphologyEx(ink, cv2.MORPH_OPEN, np.ones(size[::-1], np.uint8))
            rules |= cv2.morphologyEx(lines, cv2.MORPH_CLOSE, np.ones(close[::-1], np.uint8))
        rules = cv2.dilate(rules, np.ones((3, 3), np.uint8))
        _, ids, stats, _ = cv2.connectedComponentsWithStats((rules == 0).astype(np.uint8), connectivity=4)
        near = labels_box + np.array([-12, -8, 12, 8]) * self.h
        cells = {i: [x, y, x + w, y + t] for i, (x, y, w, t, area) in enumerate(stats) if i
                 and .8 * self.h < t < 12 * self.h and w > .8 * self.h and area > .6 * w * t}
        # Labels pull in the cells next to them; a closed shape elsewhere in the drawing is not part of the block.
        chosen, grown = {}, {i: b for i, b in cells.items() if overlaps(b, labels_box)}
        while grown:
            chosen.update(grown)
            grown = {i: b for i, b in cells.items() if i not in chosen and overlaps(b, near)
                     and any(overlaps([b[0] - 9, b[1] - 9, b[2] + 9, b[3] + 9], other) for other in grown.values())}
        return ids, chosen

    def cell_at(self, x, y):
        if not (0 <= y < self.ids.shape[0] and 0 <= x < self.ids.shape[1]):
            return 0
        cell = int(self.ids[int(y), int(x)])
        return cell if cell in self.boxes else 0

    def split(self, text):
        """Pieces of a text per cell; the detector sometimes reads across a rule."""
        cells = [self.cell_at((x0 + x1) / 2, (y0 + y1) / 2) for x0, y0, x1, y1 in text.boxes]
        start, home = 0, next(filter(None, cells), 0)
        for i, cell in enumerate([*cells, -1]):
            if cell == -1 or cell and cell != home:
                part = text.part(start, i)
                part.cell = home
                if part.text.strip():
                    yield part
                start, home = i, cell

    def within(self, cell):
        return [text for text in self.texts if text.cell == cell]

    def kind(self, text):
        return self.labels[id(text)][0]

    def next_cell(self, cell, down):
        x0, y0, x1, y1 = self.boxes[cell]
        for step in range(2, 24, 2):
            other = self.cell_at((x0 + x1) / 2, y1 + step) if down else self.cell_at(x1 + step, (y0 + y1) / 2)
            if other and other != cell:
                return other
        return 0

    def leftover(self, cell, keep):
        """Boxes of whatever is drawn in a cell apart from the kept boxes."""
        x0, y0, x1, y1 = self.boxes[cell]
        crop = self.pixels[y0:y1, x0:x1].astype(np.int16)
        inside = cv2.copyMakeBorder((self.ids[y0:y1, x0:x1] == cell).astype(np.uint8), 1, 1, 1, 1, cv2.BORDER_CONSTANT)
        outline, _ = cv2.findContours(inside, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
        cv2.drawContours(inside, outline, -1, 1, cv2.FILLED)  # a long straight edge of a logo was taken for a rule
        inside = cv2.erode(inside, np.ones((5, 5), np.uint8))[1:-1, 1:-1]
        if not inside.any():
            return []
        ink = (np.abs(crop - np.median(crop[inside > 0], axis=0)).max(axis=2) > 40) & (inside > 0)
        for kx0, ky0, kx1, ky1 in keep:
            ink[max(0, int(ky0 - y0) - 2):max(0, int(ky1 - y0) + 3), max(0, int(kx0 - x0) - 2):max(0, int(kx1 - x0) + 3)] = False
        reach = max(3, int(.6 * self.h))
        count, groups = cv2.connectedComponents(cv2.dilate(ink.astype(np.uint8), np.ones((reach, reach), np.uint8)))
        boxes = []
        for i in range(1, count):
            ys, xs = np.nonzero(ink & (groups == i))
            if len(xs) > .06 * self.h ** 2:
                boxes.append([x0 + xs.min() - 3, y0 + ys.min() - 3, x0 + xs.max() + 4, y0 + ys.max() + 4])
        return boxes

    def clear_cell(self, cell, kind):
        """Hide everything in a cell but its labels and dates."""
        keep = []
        for text in self.within(cell):
            found_kind, end = self.labels[id(text)]
            keep += [union(text.boxes[a:b]) for a, b in ([(0, end)] if found_kind and end else [])
                     + [m.span() for m in DATE.finditer(text.text)]]
        boxes = self.leftover(cell, keep)
        for box in boxes:
            self.found.hide(kind, box)
        self.done.add(cell)
        return bool(boxes)

    def walk(self, cell, kind, down):
        """Follow a label to its value cells: name, then signature or stamp, past dates and blanks."""
        hidden = False
        for _ in range(4):
            cell = self.next_cell(cell, down)
            texts = self.within(cell) if cell else []
            if not cell or any(self.kind(text) for text in texts):
                break
            named = [text for text in texts if re.search(r'[^\W\d_]', DATE.sub('', text.text)) and text.score > .5]
            if texts and not named and not any(DATE.search(text.text) for text in texts) and kind != 'PHONE':
                break
            if named and (hidden or kind == 'PERSON' and all(re.search(r'\d{2}', DATE.sub('', t.text)) for t in named)):
                break
            hidden |= self.clear_cell(cell, kind)
            if hidden and kind != 'PERSON':
                break
        return hidden

    def nearest(self, label):
        """The value next to or under a label where no rules separate them."""
        x0, y0, x1, y1 = label.box
        best = None
        for text in self.texts:
            tx0, ty0, tx1, ty1 = text.box
            if text is label or self.kind(text) or text.cell != label.cell or not re.search(r'[^\W\d_]', DATE.sub('', text.text)):
                continue
            beside = min(y1, ty1) - max(y0, ty0) > .5 * label.height and 0 <= tx0 - x1 + self.h < 10 * self.h
            under = min(x1, tx1) > max(x0, tx0) and -.5 * self.h < ty0 - y1 < 1.5 * self.h
            distance = tx0 - x1 if beside else 5 * self.h + ty0 - y1
            if (beside or under) and (best is None or distance < best[0]):
                best = distance, text
        return best and best[1]

    def hide_value(self, label, kind, end):
        rest = label.text[end:]
        if re.search(r'\w', DATE.sub('', rest)):
            dates = [m.span() for m in DATE.finditer(rest)]
            edges = [0, *(v for span in dates for v in span), len(rest)]
            for a, b in zip(edges[::2], edges[1::2]):
                if rest[a:b].strip():
                    for box in line_boxes(label.boxes[end + a:end + b]):
                        self.found.hide(kind, box)
            return
        cell = label.cell
        if cell and all(self.kind(text) in (kind, None) for text in self.within(cell)) and self.clear_cell(cell, kind):
            return
        if cell:
            beside = [self.next_cell(cell, False), next((c for c in self.boxes if self.next_cell(c, False) == cell), 0)]
            header = any(self.kind(text) == kind for c in beside if c for text in self.within(c))
            if any(self.walk(cell, kind, down) for down in ((True, False) if header else (False, True))):
                return
        value = self.nearest(label)
        if value:
            self.found.hide(kind, value.box)
        elif not any(c and not self.within(c) for c in ([self.next_cell(cell, False), self.next_cell(cell, True)] if cell else [])):
            self.found.review('title block label without a value')

    def hide_companies(self):
        for text in self.texts:
            if not COMPANY.search(text.text):
                continue
            mates = self.within(text.cell) if text.cell else []
            if mates and len(mates) <= 5 and not any(self.kind(mate) for mate in mates):
                self.clear_cell(text.cell, 'COMPANY')
            else:
                _, end = self.labels[id(text)]
                for box in line_boxes(text.boxes[end:]) if end < len(text.text) else []:
                    self.found.hide('COMPANY', box)

    def hide_marks(self):
        """Logos and signatures nobody labelled. Cells that belong to a technical label are left alone."""
        technical = set()
        for text in self.texts:
            if text.cell and self.kind(text) in ('strong', 'tech'):
                right = self.next_cell(text.cell, False)
                technical |= {text.cell, right if right and not any(map(self.kind, self.within(right))) else self.next_cell(text.cell, True)}
        for cell in self.boxes.keys() - self.done - technical:
            mates = self.within(cell)
            boxes = self.leftover(cell, [text.box for text in mates if text.score >= .6])
            boxes = [box for box in boxes if min(box[2] - box[0], box[3] - box[1]) >= .9 * self.h]
            for box in [] if boxes and self.is_projection(union(self.leftover(cell, []))) else boxes:
                if mates and len(mates) <= 5 and not any(map(self.kind, mates)):
                    self.clear_cell(cell, 'MARK')
                    break
                self.found.hide('MARK', box)

    def is_projection(self, box):
        """The first/third-angle symbol: two circles with one centre beside a cone."""
        x0, y0, x1, y1 = (max(0, int(v)) for v in box)
        gray = cv2.cvtColor(self.pixels[y0:y1, x0:x1], cv2.COLOR_BGR2GRAY)
        ink = (np.abs(gray.astype(np.int16) - int(np.median(gray))) > 60).astype(np.uint8)
        outlines, _ = cv2.findContours(cv2.copyMakeBorder(ink, 2, 2, 2, 2, cv2.BORDER_CONSTANT), cv2.RETR_LIST, cv2.CHAIN_APPROX_NONE)
        rounds = [cv2.minEnclosingCircle(c) for c in outlines if cv2.contourArea(c) > .75 * np.pi * cv2.minEnclosingCircle(c)[1] ** 2]
        return any(sum(np.hypot(a[0][0] - b[0][0], a[0][1] - b[0][1]) < .15 * a[1] for b in rounds) >= 3
                   and a[1] < .4 * (x1 - x0) for a in rounds)  # both edges of two thin rings; a ring in a logo has one pair

    def hide_stamps(self):
        blue, green, red = (self.pixels[:, :, i].astype(np.int16) for i in range(3))
        mask = ((red - green > 60) & (red - blue > 60)).astype(np.uint8)
        reach = max(3, int(.25 * self.h))
        _, _, stats, _ = cv2.connectedComponentsWithStats(cv2.dilate(mask, np.ones((reach, reach), np.uint8)))
        for x, y, w, t, _ in stats[1:]:
            box = [x, y, x + w, y + t]
            if 1.6 * self.h < min(w, t) and max(w, t) < min(10 * self.h, 2 * min(w, t)) and any(overlaps(box, b) for b in self.boxes.values()):
                self.found.hide('MARK', box)

    def hide(self):
        for text in self.texts:
            kind, end = self.labels[id(text)]
            if kind and kind not in ('strong', 'tech'):
                self.hide_value(text, kind, end)
        self.hide_companies()
        for kind, text, a, b in find_patterns(self.texts, CONTACT):
            for box in line_boxes(text.boxes[a:b]):
                self.found.hide(kind, box)
        self.hide_marks()
        self.hide_stamps()
        kinds = {kind for kind, _ in self.found.boxes}
        if 'COMPANY' not in kinds:
            self.found.review('no company name found in the title block')
        if not self.boxes:
            self.found.review('title block without ruled cells')
        if any(text.score < .6 and len(text.text) > 1 and not any(contains(box, text.box) for _, box in self.found.boxes) for text in self.texts):
            self.found.review('unreadable text in the title block')


def overlaps(a, b):
    return a[0] < b[2] and b[0] < a[2] and a[1] < b[3] and b[1] < a[3]


def merged(boxes):
    """One box where two rules found the same thing."""
    result = []
    for kind, box in sorted(boxes, key=lambda item: -area(item[1])):
        for n, (first, other) in enumerate(result):
            common = [max(box[0], other[0]), max(box[1], other[1]), min(box[2], other[2]), min(box[3], other[3])]
            if overlaps(box, other) and area(common) > .5 * area(box):
                result[n] = first, [int(v) for v in union([box, other])]
                break
        else:
            result.append((kind, box))
    return result


def area(box):
    return (box[2] - box[0]) * (box[3] - box[1])


def contains(outer, inner, slack=4):
    return outer[0] - slack <= inner[0] and outer[1] - slack <= inner[1] and outer[2] + slack >= inner[2] and outer[3] + slack >= inner[3]


def shifted(texts, x, y):
    move = np.array([x, y, x, y], float)
    return [Text(t.text, t.boxes + move, t.score, [quad + np.float32([x, y]) for quad in t.quads], t.turn) for t in texts]


def scan(reader, pixels, words, patterns, turned=False):
    height, width = pixels.shape[:2]
    scale = min(1, (READ_PIXELS / (height * width)) ** .5)
    found, texts = Found(), reader.read(pixels, scale)
    if scale < .5:
        found.review('picture too large to read at full detail')
    votes = np.bincount([t.turn for t in texts], [len(t.text) * t.score for t in texts], 4) if texts else np.zeros(4)
    if not turned and votes.argmax() and votes.max() > 2 * votes[0]:
        return scan_turned(reader, pixels, words, patterns, int(votes.argmax()))
    for labels_box, h in list(title_blocks(texts, found)):
        x0, y0, x1, y1 = (np.array(labels_box) + np.array([-30, -12, 30, 12]) * h).astype(int)
        x0, y0, x1, y1 = max(0, x0), max(0, y0), min(width, x1), min(height, y1)
        region = pixels[y0:y1, x0:x1]
        zoom = min(2.0, max(1.0, 26 / h))
        inner = shifted(texts, -x0, -y0)
        if zoom > 1.2 or scale < 1:  # small lettering: read this part again, larger
            inner = reader.read(region, zoom)
            texts = [t for t in texts if not contains([x0, y0, x1, y1], t.box, 0)] + shifted(inner, x0, y0)
        local = Found(reasons=found.reasons)
        inner = [t for t in inner if overlaps(t.box, [0, 0, x1 - x0, y1 - y0])]
        Block(region, inner, np.array(labels_box) - [x0, y0, x0, y0], h, local).hide()
        for kind, box in local.boxes:
            found.hide(kind, np.array(box) + [x0, y0, x0, y0])
    listed = find_listed(texts, words, patterns)
    for kind, boxes, _ in listed:
        for box in boxes:
            found.hide(kind, box)
    recheck(reader, pixels, listed, words, patterns, found)
    return found


def recheck(reader, pixels, listed, words, patterns, found):
    """Read the partly hidden lines once more; if the word still shows, its position was off, so hide the line."""
    quads = list({id(quad): quad for *_, text in listed for quad in text.quads}.values())
    for kind, _, text in find_listed(reader.recognize(paint(pixels.copy(), found.boxes), quads), words, patterns):
        found.hide(kind, text.box)


def scan_turned(reader, pixels, words, patterns, turn):
    """A sideways or upside-down scan: work on an upright copy and turn the boxes back."""
    found = scan(reader, np.ascontiguousarray(np.rot90(pixels, turn)), words, patterns, True)
    height, width = pixels.shape[:2]
    for n, (kind, (x0, y0, x1, y1)) in enumerate(found.boxes):
        found.boxes[n] = kind, {1: [width - y1, x0, width - y0, x1], 2: [width - x1, height - y1, width - x0, height - y0],
                                3: [y0, height - x1, y1, height - x0]}[turn]
    return found


def paint(pixels, boxes, color=PAINT):
    for _, box in boxes:
        x0, y0, x1, y1 = whole(box, pixels.shape)
        pixels[y0:y1, x0:x1] = color
    return pixels


def whole(box, shape):
    x0, y0, x1, y1 = box
    return [max(0, int(np.floor(x0))), max(0, int(np.floor(y0))), min(shape[1], int(np.ceil(x1))), min(shape[0], int(np.ceil(y1)))]


def load(data):
    """The first frame as shown on screen, plus a flat BGR copy to read."""
    image = Image.open(io.BytesIO(data))
    jpeg = image.format == 'JPEG'
    if image.format == 'PNG' and data[24] == 16 and image.getexif().get(0x0112, 1) == 1:  # Pillow would cut 16-bit colour to 8
        pixels = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_UNCHANGED)
        pixels = swap_red_blue(pixels)
    else:
        image = ImageOps.exif_transpose(image)
        if image.mode.startswith('I') or image.mode == 'F':
            image = Image.fromarray((np.asarray(image, float) / 257).clip(0, 255).astype(np.uint8))
        clear = image.mode in ('LA', 'PA', 'RGBA', 'RGBa') or 'transparency' in image.info
        pixels = np.array(image.convert('RGBA' if clear else 'L' if image.mode in ('1', 'L') else 'RGB'))
    if pixels.shape[2:] == (4,):
        pixels[pixels[:, :, 3] == 0] = 0  # colour under full transparency is invisible but would still be sent
    shown = pixels if pixels.dtype == np.uint8 else (pixels >> 8).astype(np.uint8)
    if shown.shape[2:] == (4,):
        alpha = shown[:, :, 3:] / 255
        light = alpha.any() and shown[:, :, :3][shown[:, :, 3] > 0].mean() > 128
        shown = (shown[:, :, :3] * alpha + (0 if light else 255) * (1 - alpha)).astype(np.uint8)
    return pixels, cv2.cvtColor(shown, cv2.COLOR_GRAY2BGR) if shown.ndim == 2 else swap_red_blue(shown), jpeg


def swap_red_blue(pixels):
    return pixels if pixels.ndim == 2 else np.ascontiguousarray(pixels[:, :, [2, 1, 0, 3][:pixels.shape[2]]])


def encode(pixels, jpeg):
    """A new file made from pixels only, so nothing of the original file comes along."""
    if pixels.dtype == np.uint16:
        return base64.b64encode(cv2.imencode('.png', swap_red_blue(pixels))[1].tobytes()).decode()
    out = io.BytesIO()
    if jpeg:
        Image.fromarray(pixels).save(out, 'JPEG', quality=95, subsampling=0)
    else:
        Image.fromarray(pixels).save(out, 'PNG', compress_level=4)
    return base64.b64encode(out.getvalue()).decode()


def mask(request):
    pixels, shown, jpeg = load(base64.b64decode(request['image']))
    patterns = {kind: re.compile(source, re.ASCII) for kind, source in request.get('patterns', {}).items()}
    found = scan(Reader(request['modelsDir']), shown, request.get('words', []), patterns)
    boxes = [(kind, whole(box, pixels.shape)) for kind, box in found.boxes]
    boxes = [(kind, box) for kind, box in boxes if box[0] < box[2] and box[1] < box[3]]
    boxes = merged(boxes)
    color = np.array((*PAINT, 255), pixels.dtype) * (257 if pixels.dtype == np.uint16 else 1)
    paint(pixels, boxes, color[0] if pixels.ndim == 2 else color[:pixels.shape[2]])
    return {'image': encode(pixels, jpeg), 'mimeType': 'image/jpeg' if jpeg else 'image/png',
            'masked': [{'kind': kind, 'box': box} for kind, box in boxes], 'review': bool(found.reasons), 'reasons': found.reasons}


def main():
    reply_to = os.fdopen(os.dup(1), 'w', encoding='utf-8')
    os.dup2(2, 1)  # anything a library prints goes to stderr
    try:
        reply, code = mask(json.load(sys.stdin)), 0
    except Exception as error:
        reply, code = {'error': f'{type(error).__name__}: {error}'}, 1
    reply_to.write(json.dumps(reply, ensure_ascii=False))
    reply_to.close()
    return code


if __name__ == '__main__':
    sys.exit(main())
