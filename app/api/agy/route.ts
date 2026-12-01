import { isAbsolute } from 'node:path';
import { stat, realpath } from 'node:fs/promises';
import { agyRetryDelay, createAgy, getAgy, noteAgyPrompt } from '@/lib/agy-sessions';
import { getAllowedFileRoots, isFilePathAllowed, isExistingFilePathAllowed } from '@/lib/file-access';
import { object, isAgyId, type Attachment } from '@/lib/agy-chat';
import { isApiRequestAllowed, hasJsonContentType } from '@/lib/request-security';
import { getUpdateMutationBlock } from '@/lib/update-maintenance';

const fail = (message: string, status: number) => Response.json({ error: message }, { status });
export async function POST(req: Request) {
  if (!isApiRequestAllowed(req)) return fail('Access denied', 403);
  if (!hasJsonContentType(req)) return fail('Expected JSON', 415);
  try {
    const body = object(await req.json());
    if (getUpdateMutationBlock() && (body.action === 'create' || body.action === 'submit')) return fail('Update in progress', 503);
    const keys = (names: string[]) => Object.keys(body).every(k => names.includes(k));
    if (body.action === 'create' && keys(['action','cwd']) && typeof body.cwd === 'string' && isAbsolute(body.cwd)) {
      const roots = await getAllowedFileRoots();
      if (!isFilePathAllowed(body.cwd, roots) || !isExistingFilePathAllowed(body.cwd, roots)) return fail('Access denied', 403);
      const cwd = await realpath(body.cwd);
      if (!(await stat(cwd)).isDirectory()) return fail('Expected directory', 400);
      return Response.json(await createAgy(cwd));
    }
    if (typeof body.id !== 'string' || !isAgyId(body.id)) return fail('Invalid session', 400);
    if (body.action === 'submit' && keys(['action','id','text','attachments']) && typeof body.text === 'string' && Array.isArray(body.attachments)) {
      const attachments: Attachment[] = []; let size = body.text.length;
      for (const value of body.attachments) {
        const a = object(value);
        if (typeof a.name !== 'string' || typeof a.mimeType !== 'string' || typeof a.data !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(a.data)) return fail('Invalid attachment', 400);
        attachments.push({ name: a.name, mimeType: a.mimeType, data: a.data }); size += a.data.length;
      }
      if (size > 20 * 1024 * 1024) return fail('첨부 파일이 너무 커.', 413);
      const chat = await getAgy(body.id);
      chat.submit(body.text, attachments); noteAgyPrompt(body.id, body.text || attachments[0]?.name || '');
    } else if (body.action === 'answer' && keys(['action','id','request','option']) && typeof body.request === 'string' && (body.option === null || typeof body.option === 'string')) {
      (await getAgy(body.id)).answer(body.request, body.option);
    } else if (body.action === 'cancel' && keys(['action','id'])) (await getAgy(body.id)).cancel();
    else return fail('Unsupported Gemini action', 400);
    return Response.json({ ok: true });
  } catch (e) { return fail(e instanceof Error ? e.message : String(e), 400); }
}
export async function GET(req: Request) {
  if (!isApiRequestAllowed(req)) return fail('Access denied', 403);
  const id = new URL(req.url).searchParams.get('id');
  if (!id || !isAgyId(id)) return fail('Invalid session', 400);
  try {
    const chat = await getAgy(id); const encoder = new TextEncoder(); let cleanup: (() => void) | undefined;
    const stream = new ReadableStream<Uint8Array>({ start(controller) {
      let queued = false;
      const emit = () => {
        queued = false;
        if (!cleanup) return;
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(chat.view)}\n\n`));
        if (chat.closed) close(); // EventSource reconnects and negotiates session/load.
      };
      const update = () => { if (!queued) { queued = true; queueMicrotask(emit); } };
      const close = () => { if (cleanup) { cleanup(); controller.close(); } };
      // Production Next waits for active responses before process.exit on SIGTERM.
      // Bound this stream's lifetime so a connected browser cannot hold shutdown open.
      const renewal = setTimeout(() => {
        controller.enqueue(encoder.encode('retry: 250\nevent: renew\ndata: {}\n\n'));
        close();
      }, 30_000);
      const unsubscribe = chat.subscribe(update);
      cleanup = () => { clearTimeout(renewal); unsubscribe(); req.signal.removeEventListener('abort', close); cleanup = undefined; };
      req.signal.addEventListener('abort', close, { once: true }); if (req.signal.aborted) close(); else emit();
    }, cancel() { cleanup?.(); } });
    return new Response(stream, { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' } });
  } catch (e) {
    const delay = agyRetryDelay(id);
    const event = delay ? `retry: ${delay}\n\n` : `event: unavailable\ndata: ${JSON.stringify(String(e instanceof Error ? e.message : e))}\n\n`;
    return new Response(event, { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' } });
  }
}
