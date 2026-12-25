"""Made-up drawings for company-mask-image.test.ts. Every name, number and address here is invented.

draw <dir> <font>   write the pictures plus manifest.json
check <dir> <models>         read stdin [{name, boxes}], compare <name> with masked-<name>, print findings
"""
import json
import random
import sys
from contextlib import redirect_stdout
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont, PngImagePlugin

RED = (205, 30, 40)
BLUE = (20, 80, 170)
SECRET = 'SecretAuthor-Gaon'


class Sheet:
    def __init__(self, width, height, font):
        self.image = Image.new('RGB', (width, height), 'white')
        self.draw = ImageDraw.Draw(self.image)
        self.font = font

    def text(self, x, y, value, size=34, fill='black', anchor='lm'):
        self.draw.text((x, y), value, fill, ImageFont.truetype(self.font, size), anchor)

    def cell(self, x, y, w, h, value='', size=34):
        self.draw.rectangle((x, y, x + w, y + h), outline='black', width=3)
        if value:
            self.text(x + w // 2, y + h // 2, value, size, anchor='mm')
        return [x + 6, y + 6, x + w - 6, y + h - 6]

    def signature(self, box, seed):
        rng = random.Random(seed)
        x0, y0, x1, y1 = box
        points = [(x0 + 15 + (x1 - x0 - 30) * i / 14, rng.uniform(y0 + 12, y1 - 12)) for i in range(15)]
        self.draw.line(points, (25, 25, 60), 4, 'curve')
        return box

    def stamp(self, cx, cy, value, r=46):
        self.draw.ellipse((cx - r, cy - r, cx + r, cy + r), outline=RED, width=5)
        self.text(cx, cy, value, 30, RED, 'mm')
        return [cx - r, cy - r, cx + r, cy + r]

    def logo(self, x, y, size=64):
        self.draw.polygon([(x, y + size), (x + size // 2, y), (x + size, y + size)], BLUE)
        self.draw.ellipse((x + size, y + 8, x + size + 50, y + 58), outline=BLUE, width=10)
        return [x, y, x + size + 50, y + size]

    def projection(self, x, y):
        self.draw.polygon([(x, y + 12), (x + 60, y), (x + 60, y + 60), (x, y + 48)], outline='black', width=3)
        for r in (30, 18):
            self.draw.ellipse((x + 110 - r, y + 30 - r, x + 110 + r, y + 30 + r), outline='black', width=3)
        return [x, y, x + 140, y + 60]


def views(s, note):
    d = s.draw
    width, height = s.image.size
    d.rectangle((60, 60, width - 60, height - 60), outline='black', width=5)
    d.rectangle((400, 500, 1300, 1100), outline='black', width=4)
    d.ellipse((700, 650, 1000, 950), outline='black', width=4)
    d.ellipse((780, 730, 920, 870), outline='black', width=4)
    d.line((400, 400, 1300, 400), 'black', 2)
    s.text(850, 370, '120 ±0.05', 36, anchor='mm')
    d.line((400, 1200, 1300, 1200), RED, 3)
    d.line((400, 1120, 400, 1220), RED, 3)
    s.text(850, 1170, '85.5 +0.02', 36, RED, 'mm')
    s.text(1400, 600, '4-M8 TAP DP16', 36)
    s.text(1400, 700, 'Ra 1.6', 36)
    s.text(1400, 800, 'R12', 36)
    d.polygon([(1900, 1000), (2700, 1000), (2700, 540)], outline='black', width=4)
    s.text(2060, 950, '30°', 36)
    side = Image.new('RGB', (260, 50), 'white')
    ImageDraw.Draw(side).text((130, 25), '64.25', 'black', ImageFont.truetype(s.font, 36), 'mm')
    s.image.paste(side.rotate(90, expand=True), (300, 670))
    s.text(200, 1500, note, 36)
    s.text(200, 1570, '1. BREAK ALL SHARP EDGES C0.5', 36)


def korean(font):
    s = Sheet(3307, 2339, font)
    views(s, '2. 표면처리는 가온정밀 표준 GJS-01 적용')
    x, y = 1887, 1759
    marks = []
    s.cell(x, y, 300, 110)
    marks.append(s.logo(x + 90, y + 24))
    s.cell(x + 300, y, 160, 110, '회사명')
    s.cell(x + 460, y, 900, 110, '(주)가온정밀', 48)
    for i, (label, name, day) in enumerate([('설계', '홍길동', '2026.03.04'), ('제도', '김하늘', '2026.03.05'),
                                            ('검토', None, '2026.03.06'), ('승인', None, '2026.03.09')]):
        left = x + i * 200
        s.cell(left, y + 110, 200, 70, label)
        box = s.cell(left, y + 180, 200, 110, name or '')
        s.cell(left, y + 290, 200, 60, day, 28)
        if label == '검토':
            marks.append(s.signature(box, 3))
        if label == '승인':
            marks.append(s.stamp(left + 100, y + 235, '박바다'))
    for i, (label, value) in enumerate([('척도', '1:2'), ('재질', 'S45C'), ('고객사', '한빛중공업')]):
        s.cell(x + 800, y + 110 + i * 80, 160, 80, label)
        s.cell(x + 960, y + 110 + i * 80, 400, 80, value)
    for left, width, value in [(0, 120, '도명'), (120, 480, '베어링 하우징'), (600, 120, '도번'),
                               (720, 340, 'KX-2048-A'), (1060, 120, 'REV'), (1180, 180, 'B2')]:
        s.cell(x + left, y + 350, width, 90, value)
    s.cell(x, y + 440, 1360, 70, 'TEL 031-555-0199   hong@example.test', 30)
    return s.image, {
        'gone': ['가온정밀', '홍길동', '김하늘', '한빛중공업', '박바다', '031-555-0199', 'hong@example.test'],
        'kept': ['120 ±0.05', '85.5 +0.02', '64.25', '4-M8 TAP', 'Ra 1.6', 'R12', '30°', 'BREAK ALL SHARP EDGES C0.5',
                 '표면처리는', '표준 GJS-01', '1:2', 'S45C', '베어링 하우징', 'KX-2048-A', 'B2', '2026.03.04',
                 '2026.03.05', '2026.03.06', '2026.03.09', '설계', '승인', '고객사'],
        'marks': marks, 'clear': [],
    }


def english(font, title='TITLE', number='DWG NO.', scale='SCALE'):
    s = Sheet(3307, 2339, font)
    views(s, '2. FINISH PER GAON PRECISION STD 7')
    s.text(2200, 1580, 'USE ALPHA INC. STANDARD', 34)
    x, y = 1787, 1719
    marks = []
    s.cell(x, y, 760, 140)
    marks.append(s.logo(x + 20, y + 36))
    s.text(x + 170, y + 50, 'GAON PRECISION CO., LTD.', 38)
    s.text(x + 170, y + 100, '12 Sample-ro, Hwaseong', 28)
    s.cell(x + 760, y, 240, 70, 'CUSTOMER')
    s.cell(x + 1000, y, 460, 70, 'HANBIT MARINE')
    s.cell(x + 760, y + 70, 240, 70, 'MATERIAL')
    s.cell(x + 1000, y + 70, 460, 70, 'AL6061-T6')
    for i, (label, name, day) in enumerate([('DRAWN', 'J. HONG', '2026-03-04'), ('CHECKED', None, '2026-03-06'),
                                            ('APPROVED', 'M. PARK', '2026-03-09')]):
        top = y + 140 + i * 80
        s.cell(x, top, 220, 80, label)
        box = s.cell(x + 220, top, 300, 80)
        s.text(x + 240, top + 40, name or '', 30)
        s.cell(x + 520, top, 240, 80, day, 30)
        if not name:
            marks.append(s.signature(box, 8))
    marks.append(s.stamp(x + 470, y + 340, 'M.P', 36))
    s.cell(x + 760, y + 140, 160, 80, title, 28)
    s.cell(x + 920, y + 140, 540, 80, 'BEARING HOUSING')
    s.cell(x + 760, y + 220, 160, 80, number, 28)
    s.cell(x + 920, y + 220, 540, 80, 'KX-3071-C')
    for left, width, value in [(760, 130, scale), (890, 130, '1:5'), (1020, 100, 'REV'), (1120, 100, 'D4')]:
        s.cell(x + left, y + 300, width, 80, value, 30)
    s.cell(x + 1220, y + 300, 240, 80)
    clear = [s.projection(x + 1270, y + 310)]
    s.cell(x, y + 380, 1460, 70, 'E-MAIL hong@example.test   TEL 010-1234-5678', 30)
    return s.image, {
        'gone': ['GAON', 'PRECISION', 'LTD', 'Hwaseong', 'HANBIT', 'HONG', 'PARK', 'hong@example.test', '010-1234-5678'],
        'kept': ['120 ±0.05', '85.5 +0.02', '64.25', '4-M8 TAP', 'Ra 1.6', 'R12', '30°', 'BREAK ALL SHARP EDGES C0.5',
                 'FINISH PER', 'STD 7', 'USE ALPHA INC. STANDARD', 'AL6061-T6', 'BEARING HOUSING', 'KX-3071-C', '1:5', 'D4', '2026-03-04',
                 '2026-03-06', '2026-03-09', 'DRAWN', 'APPROVED', 'CUSTOMER'],
        'marks': marks, 'clear': clear,
    }


def screenshot(font):
    """An editor window with the words that label title blocks, but no drawing."""
    s = Sheet(1920, 1080, font)
    s.draw.rectangle((0, 0, 1920, 1080), (30, 30, 34))
    s.draw.rectangle((0, 0, 1920, 40), (50, 50, 56))
    for i, name in enumerate(['파일', '편집', '보기', '확인', '담당']):
        s.text(20 + i * 90, 20, name, 20, (220, 220, 220))
    s.draw.ellipse((1500, 200, 1600, 300), outline=RED, width=5)
    lines = ['export function scaleTitle(title: string, scale = 1) {', '  const checked = title.trim();',
             '  // 담당 화면에서 확인 버튼을 누르면 저장한다', '  if (!checked) return null;',
             '  return { checked, scale, material: "S45C" };', '}', '', 'const approved = items.filter((item) => item.approved);']
    for i in range(28):
        s.text(80, 80 + i * 34, f'{i + 1:>3}  {lines[i % len(lines)]}', 20, (212, 212, 212))
    return s.image, {'gone': [], 'kept': [], 'marks': [], 'clear': []}


def settings(font):
    s = Sheet(1000, 600, font)
    for i, line in enumerate(['Title: Sales', 'Scale: 100%', 'Company: Acme']):
        s.text(100, 100 + i * 60, line, 36)
    return s.image, {'gone': [], 'kept': ['Sales', '100%', 'Acme'], 'marks': [], 'clear': []}


def draw(out, font):
    info = PngImagePlugin.PngInfo()
    info.add_text('Author', SECRET)
    info.add_itxt('Comment', SECRET)
    manifest = {}
    for name, (image, facts) in (('korean.png', korean(font)), ('english.png', english(font)), ('code.png', screenshot(font)),
                                  ('parts.png', english(font, 'PART NAME', 'PART NO.', 'UNITS')), ('settings.png', settings(font))):
        image.save(out / name, pnginfo=info)
        manifest[name] = facts
    # The same English sheet as a phone photo would arrive: stored sideways with an EXIF turn.
    exif = Image.Exif()
    exif[0x0112], exif[0x013B] = 6, SECRET
    Image.open(out / 'english.png').rotate(90, expand=True).save(out / 'english.jpg', quality=92, exif=exif, comment=SECRET.encode())
    manifest['english.jpg'] = manifest['english.png']
    (out / 'manifest.json').write_text(json.dumps(manifest, ensure_ascii=False), 'utf-8')


def squash(text):
    return ''.join(text.split()).casefold().replace('o', '0')  # C0.5 is often read as CO.5


def read(engine, image):
    import numpy as np
    pixels = np.asarray(image.convert('RGB'))[:, :, ::-1]
    sideways = np.rot90(pixels[:, :pixels.shape[1] // 8], -1)  # the dimension that runs up the left side
    rows = [row for view in (pixels, sideways) for row in engine(np.ascontiguousarray(view), use_cls=False)[0] or []]
    return squash('\n'.join(row[1] for row in rows))


def check(out, models, results):
    import numpy as np
    from PIL import ImageOps
    from rapidocr_onnxruntime import RapidOCR
    engine = RapidOCR(rec_model_path=f'{models}/korean_PP-OCRv5_rec_mobile.onnx', rec_keys_path=f'{models}/ppocrv5_korean_dict.txt',
                      max_side_len=4000, text_score=0.3, intra_op_num_threads=4, inter_op_num_threads=1)
    manifest = json.loads((out / 'manifest.json').read_text('utf-8'))
    report = {}
    for name, boxes in results.items():
        facts = manifest[name]
        before = ImageOps.exif_transpose(Image.open(out / name)).convert('RGB')
        after = Image.open(out / f'masked-{name}').convert('RGB')
        old, new = np.asarray(before), np.asarray(after)
        outside = np.ones(old.shape[:2], bool)
        for x0, y0, x1, y1 in boxes:
            outside[y0:y1, x0:x1] = False
        source, seen = read(engine, before), read(engine, after)
        painted = ~outside

        def ink_left(box):
            x0, y0, x1, y1 = box
            return int(((old[y0:y1, x0:x1].min(axis=2) < 200) & ~painted[y0:y1, x0:x1]).sum())
        report[name] = {
            'sameSize': before.size == after.size,
            'changedOutside': int((old[outside] != new[outside]).any(axis=-1).sum()) if before.size == after.size else -1,
            'unread': [item for item in facts['gone'] + facts['kept'] if squash(item) not in source],
            'leaked': [item for item in facts['gone'] if squash(item) in seen],
            'lost': [item for item in facts['kept'] if squash(item) not in seen],
            'marksLeft': [box for box in facts['marks'] if ink_left(box) > 0],
            'clearHidden': [box for box in facts['clear'] if painted[box[1]:box[3], box[0]:box[2]].any()],
        }
    return report


if __name__ == '__main__':
    mode, folder, last = sys.argv[1], Path(sys.argv[2]), sys.argv[3]
    if mode == 'draw':
        draw(folder, last)
    else:
        with redirect_stdout(sys.stderr):
            found = check(folder, last, json.load(sys.stdin))
        print(json.dumps(found, ensure_ascii=False))
