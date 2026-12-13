const MARKER = "[repeat previous ";

// A fixed lookahead bounds work on unique logs. Extend only whole, identical blocks, then advance
// past the entire run even if it is too short to save space. Never normalize whitespace or CRLF.
export function foldRepeatedLines(text: string, url: string): string | undefined {
  if (text.includes(MARKER) || /^\[[^\]\n]+#[0-9A-Z]{4}\]$/m.test(text)) return;
  const lines = text.split("\n");
  let folded: string[] | undefined;
  let kept = 0;
  for (let at = 0; at < lines.length; at++) {
    for (let width = 1; width <= 8 && at + 3 * width <= lines.length; width++) {
      let end = at + width;
      while (end < lines.length && lines[end] === lines[end - width]) end++;
      const copies = Math.floor((end - at) / width);
      if (copies < 3) continue;
      end = at + copies * width;
      let removed = 0;
      for (let i = at + width; i < end; i++) removed += lines[i]!.length + 1;
      if (removed >= 256) {
        folded ??= [];
        for (let i = kept; i < at + width; i++) folded.push(lines[i]!);
        folded.push(`${MARKER}${width} line(s) ${copies - 1} more times; original: ${url}:raw]`);
        kept = end;
      }
      at = end - 1;
      break;
    }
  }
  if (!folded) return;
  for (let i = kept; i < lines.length; i++) folded.push(lines[i]!);
  return folded.join("\n");
}
