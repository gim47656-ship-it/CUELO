#!/usr/bin/env python3
"""Show and edit CP949 text files, which `read` and `edit` refuse. Keeps every untouched byte.

  cp949_edit.py show FILE [FIRST-LAST]     numbered lines as UTF-8
  cp949_edit.py apply [--ascii] <<'EDIT'   whole-line replacements, any number of files and blocks
  FILE path/to/Form1.vb
  <<<<<<<
  old lines, copied exactly
  =======
  new lines (none deletes)
  >>>>>>>
  EDIT

Each old block must match exactly once. Any failure leaves every file as it was.
An ASCII-only file fits both encodings, so apply takes one only with --ascii: use that when the project stores it as CP949.
"""
import hashlib
import os
import re
import shutil
import signal
import sys
import tempfile


class Refused(Exception):
    pass


def load(path):
    """Returns (bytes, [line, ending, line, ending, ..., last line]) of a file that is safe to treat as CP949."""
    with open(path, "rb") as file:
        raw = file.read()
    if not raw.isascii():
        try:
            raw.decode("utf-8")
        except UnicodeDecodeError:
            pass
        else:
            raise Refused(f"{path}: UTF-8 file, use `edit`")
    try:
        text = raw.decode("cp949")
    except UnicodeDecodeError as error:
        raise Refused(f"{path}: not CP949 at byte {error.start}")
    if text.encode("cp949") != raw:
        raise Refused(f"{path}: CP949 decoding does not round-trip")
    return raw, re.split(r"(\r\n|\n|\r)", text)


def parse(script):
    """Returns [(path, old lines, new lines, script line number)]."""
    blocks, path, old, new = [], None, None, None
    for number, line in enumerate(script.split("\n"), 1):
        line = line.removesuffix("\r")
        if old is None:
            if line.startswith("FILE "):
                path = os.path.realpath(line[5:].strip())
            elif line == "<<<<<<<" and path:
                old, start = [], number
            elif line.strip():
                raise Refused(f"script line {number}: expected `FILE path` or `<<<<<<<`")
        elif new is None:
            if line == "=======":
                new = []
            else:
                old.append(line)
        elif line == ">>>>>>>":
            if not old:
                raise Refused(f"script line {start}: empty old block; repeat a neighbouring line to insert")
            blocks.append((path, old, new, start))
            old = new = None
        else:
            new.append(line)
    if old is not None:
        raise Refused(f"script line {start}: block is not closed")
    if not blocks:
        raise Refused("no edit blocks")
    return blocks


def replace(parts, old, new, where):
    lines, endings = parts[::2], parts[1::2] + [""]
    if not lines[-1]:  # what follows the final newline is not a line
        lines.pop()
        endings.pop()
    hits = [i for i in range(len(lines) - len(old) + 1) if lines[i:i + len(old)] == old]
    if len(hits) != 1:
        at = ", ".join(str(i + 1) for i in hits[:10])
        raise Refused(f"{where}: old block matches {len(hits)} places{f' (lines {at})' if at else ''}")
    first, end = hits[0], hits[0] + len(old)
    # The last replaced line keeps its own ending, so a file without a final newline stays that way.
    inner = endings[first] or (endings[first - 1] if first else "\n")
    kept = endings[first:end]
    new_endings = [kept[i] if i < len(kept) - 1 else inner for i in range(len(new) - 1)] + kept[-1:] if new else []
    lines[first:end], endings[first:end] = new, new_endings
    if not lines or endings[-1]:
        lines.append("")
        endings.append("")
    return [part for pair in zip(lines, endings) for part in pair][:-1], first


def encode(parts, path):
    text = "".join(parts)
    try:
        return text.encode("cp949")
    except UnicodeEncodeError as error:
        line = len(re.findall(r"\r\n|\n|\r", text[:error.start])) + 1
        raise Refused(f"{path}:{line}: CP949 has no {text[error.start]!r} (U+{ord(text[error.start]):04X})")


def stage(path, data):
    """Writes data next to path and returns the temporary file, ready to replace it."""
    handle, temporary = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".cp949-edit-")
    try:
        with os.fdopen(handle, "wb") as file:
            file.write(data)
        shutil.copymode(path, temporary)
    except BaseException:
        os.unlink(temporary)
        raise
    return temporary


def swap(path, expected, source):
    """Replaces path with source in one step, so path never goes missing, if path still holds the expected bytes."""
    with open(path, "rb") as file:
        if file.read() != expected:
            raise Refused(f"{path}: changed by something else since it was read; read it again")
    os.replace(source, path)


def commit(changes):
    """Replaces every (path, expected bytes, new bytes) or none of them. Everything a rollback needs is on disk before the first replacement."""
    temporaries, staged, replaced, stopped = [], [], [], []
    # A tool timeout sends SIGTERM, which would skip the rollback below. Only note it and check between files.
    previous = signal.signal(signal.SIGTERM, lambda *_: stopped.append(True))
    try:
        for path, raw, data in changes:
            for content in (data, raw):
                temporaries.append(stage(path, content))
            staged.append((path, raw, data, *temporaries[-2:]))
        for path, raw, data, new, backup in staged:
            if stopped:
                raise Refused("stopped by SIGTERM before every file was replaced")
            swap(path, raw, new)
            replaced.append((path, data, backup))
    except BaseException:
        for path, data, backup in reversed(replaced):
            try:
                swap(path, data, backup)
            except (Refused, OSError) as error:
                temporaries.remove(backup)
                print(f"cp949_edit: {path} was not put back ({error}); its original is {backup}", file=sys.stderr)
        raise
    finally:
        for temporary in temporaries:
            try:
                os.unlink(temporary)
            except FileNotFoundError:
                pass  # moved into place
            except OSError as error:
                print(f"cp949_edit: leftover {temporary} ({error})", file=sys.stderr)
        signal.signal(signal.SIGTERM, previous)


def endings_of(parts):
    names = {"\r\n": "CRLF", "\n": "LF", "\r": "CR"}
    return " ".join(f"{name} {parts[1::2].count(value)}" for value, name in names.items() if value in parts[1::2]) or "one line"


def apply(script, ascii_ok):
    files = {}
    for path, old, new, start in parse(script):
        if path not in files:
            raw, parts = load(path)
            if raw.isascii() and not ascii_ok:
                raise Refused(f"{path}: ASCII only, so it may be UTF-8; use `edit`, or `apply --ascii` if the project stores it as CP949")
            files[path] = [raw, parts, parts, []]
        entry = files[path]
        entry[2], first = replace(entry[2], old, new, f"{path} (script line {start})")
        entry[3].append(f"{first + 1}: -{len(old)} +{len(new)}")
    results = [(path, raw, before, after, changes, encode(after, path)) for path, (raw, before, after, changes) in files.items()]
    commit([(path, raw, data) for path, raw, _, _, _, data in results])
    for path, raw, before, after, changes, data in results:
        print(f"{path}: {len(raw)} -> {len(data)} bytes, {endings_of(before)} -> {endings_of(after)}, "
              f"sha256 {hashlib.sha256(data).hexdigest()[:12]}; line {'; '.join(changes)}")


def show(path, span=None):
    lines = load(path)[1][::2]
    if not lines[-1]:
        lines.pop()
    first, last = (int(value) for value in span.split("-")) if span else (1, len(lines))
    for number in range(max(first, 1), min(last, len(lines)) + 1):
        print(f"{number}:{lines[number - 1]}")


def main(arguments):
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
    try:
        if arguments[:1] == ["show"] and len(arguments) in (2, 3) and re.fullmatch(r"\d+-\d+", (arguments[2:] or ["1-1"])[0]):
            show(*arguments[1:])
        elif arguments in (["apply"], ["apply", "--ascii"]):
            apply(sys.stdin.buffer.read().decode("utf-8"), "--ascii" in arguments)
        else:
            print(__doc__, file=sys.stderr)
            return 2
    except (Refused, OSError, UnicodeDecodeError) as error:
        print(f"cp949_edit: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
