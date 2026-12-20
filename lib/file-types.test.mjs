import assert from "node:assert/strict";
import test from "node:test";

async function loadSubject() {
  return import("./file-types.ts");
}

test("detects image, audio, and document preview paths", async () => {
  const {
    getAudioMime,
    getDocumentMime,
    getImageMime,
    isAudioPath,
    isDocumentPreviewPath,
    isImagePath,
  } = await loadSubject();

  assert.equal(getImageMime("/tmp/screenshot.PNG"), "image/png");
  assert.equal(getAudioMime("C:\\Users\\me\\voice.OPUS"), "audio/ogg");
  assert.equal(getDocumentMime("/tmp/report.docx"), "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  assert.equal(isImagePath("/tmp/screenshot.PNG"), true);
  assert.equal(isAudioPath("C:\\Users\\me\\voice.OPUS"), true);
  assert.equal(isDocumentPreviewPath("/tmp/report.pdf"), true);
  assert.equal(isDocumentPreviewPath("/tmp/report.txt"), false);
});

test("detects the six video types and keeps .weba as audio", async () => {
  const { getAudioMime, getMediaMime, getVideoMime, isAudioPath, isVideoPath } = await loadSubject();

  assert.equal(getVideoMime("/tmp/개선 영상.MP4"), "video/mp4");
  assert.equal(getVideoMime("C:\\clips\\take.m4v"), "video/mp4");
  assert.equal(getVideoMime("/tmp/screen.mov"), "video/quicktime");
  assert.equal(getVideoMime("/tmp/record.webm"), "video/webm");
  assert.equal(getVideoMime("/tmp/clip.ogv"), "video/ogg");
  assert.equal(getVideoMime("/tmp/movie.mkv"), "video/x-matroska");
  assert.equal(isVideoPath("/tmp/record.webm"), true);
  assert.equal(isAudioPath("/tmp/record.webm"), false);
  assert.equal(getAudioMime("/tmp/voice.weba"), "audio/webm");
  assert.equal(isVideoPath("/tmp/voice.weba"), false);
  assert.equal(isVideoPath("/tmp/notes.txt"), false);
  assert.equal(getMediaMime("/tmp/movie.mkv"), "video/x-matroska");
  assert.equal(getMediaMime("/tmp/notes.txt"), null);
});

test("extracts extensions from mixed path styles", async () => {
  const { documentPreviewKind, getFileExt } = await loadSubject();

  assert.equal(getFileExt("/tmp/archive.tar.gz"), "gz");
  assert.equal(getFileExt("C:\\Users\\me\\photo.AVIF"), "avif");
  assert.equal(documentPreviewKind("/tmp/manual.PDF"), "pdf");
  assert.equal(documentPreviewKind("/tmp/manual.md"), null);
});
