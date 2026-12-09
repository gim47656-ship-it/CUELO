function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function wrapDocxPreviewHtml(bodyHtml: string, fileName: string): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  /* A standalone document in an iframe cannot read the app's tokens, so it repeats the light
     workbench palette values (app/globals.css 「CUELO workbench palette」). No drawn lines:
     the page sits on the panel tone, table rows separate by alternating fills. */
  :root { color-scheme: light; }
  html, body { margin: 0; min-height: 100%; background: #D9DFE2; color: #151D22; }
  body { font-family: "Wanted Sans Variable", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; padding: 28px; word-break: keep-all; overflow-wrap: anywhere; }
  main {
    box-sizing: border-box;
    max-width: 840px;
    min-height: calc(100vh - 56px);
    margin: 0 auto;
    padding: 56px 64px;
    border-radius: 6px;
    background: #FBFCFC;
  }
  .file-title {
    margin: 0 0 32px;
    color: #3D4A52;
    font: 12px "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    word-break: break-word;
  }
  h1, h2, h3, h4, h5, h6 { line-height: 1.3; margin: 1.1em 0 0.45em; color: #151D22; }
  p { margin: 0.65em 0; line-height: 1.7; }
  table { border-collapse: collapse; max-width: 100%; margin: 1em 0; }
  th, td { padding: 6px 9px; vertical-align: top; }
  th { font-weight: 650; }
  tr:nth-child(odd) > :is(th, td) { background: #EFF2F3; }
  img { max-width: 100%; height: auto; }
  pre { white-space: pre-wrap; overflow-wrap: anywhere; }
  a { color: #151D22; text-underline-offset: 2px; }
  @media (max-width: 720px) {
    body { padding: 0; background: #FBFCFC; }
    main { min-height: 100vh; padding: 28px 22px; border-radius: 0; }
  }
</style>
</head>
<body>
<main>
<div class="file-title">${escapeHtml(fileName)}</div>
${bodyHtml}
</main>
</body>
</html>`;
}
