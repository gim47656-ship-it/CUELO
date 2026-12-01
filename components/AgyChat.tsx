'use client';
import { useEffect, useRef, useState } from 'react';
import { agyFace, type View, type Attachment } from '@/lib/agy-chat';
import type { SessionInfo } from '@/lib/types';

export async function agyAction(body: Record<string, unknown>) {
  const response = await fetch('/api/agy', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const value = await response.json(); if (!response.ok) throw new Error(value.error || `HTTP ${response.status}`); return value;
}
function readAttachment(file: File): Promise<Attachment> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader(); reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve({ name: file.name, mimeType: file.type || 'application/octet-stream', data: String(reader.result).split(',')[1] }); reader.readAsDataURL(file);
  });
}
import { ActionButton } from '@seed-design/react';
export function AgyChat({ session }: { session: SessionInfo }) {
  const [view, setView] = useState<View | null>(null), [error, setError] = useState(''), [text, setText] = useState(''), [pending, setPending] = useState(false);
  const [files, setFiles] = useState<File[]>([]); const upload = useRef<HTMLInputElement>(null), scroll = useRef<HTMLDivElement>(null), follow = useRef(true);
  const id = session.id;
  useEffect(() => {
    const events = new EventSource(`/api/agy?id=${encodeURIComponent(id)}`);
    let renewing = false;
    events.addEventListener('renew', () => { renewing = true; });
    events.onmessage = e => { setView(JSON.parse(e.data)); setError(''); };
    events.onerror = () => {
      if (renewing) { renewing = false; return; }
      setView(null); setError('Gemini 연결을 다시 시도하고 있어.');
    };
    events.addEventListener('unavailable', e => { setError(JSON.parse(e.data)); events.close(); });
    return () => events.close();
  }, [id]);
  useEffect(() => { if (scroll.current && follow.current) scroll.current.scrollTop = scroll.current.scrollHeight; }, [view]);
  async function act(body: Record<string, unknown>) { await agyAction({ ...body, id }); }
  async function run(fn: () => Promise<void>) { setPending(true); setError(''); try { await fn(); } catch (e) { setError(String(e instanceof Error ? e.message : e)); } finally { setPending(false); } }
  const face = agyFace(view?.office === true);
  const submit = () => run(async () => {
    if (files.reduce((sum, f) => sum + f.size, 0) > 14 * 1024 * 1024) throw new Error('첨부 파일은 합계 14 MB까지 보낼 수 있어.');
    const attachments = await Promise.all(files.map(readAttachment)); await act({ action: 'submit', text, attachments });
    setText(''); setFiles([]); if (upload.current) upload.current.value = '';
  });
  return <section className="chat-window relative flex h-full min-w-0 flex-col overflow-hidden" aria-label="Gemini">
    <div ref={scroll} onScroll={e => { const el = e.currentTarget; follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48; }} className="min-h-0 flex-1 overflow-y-auto p-4">
      <div className="mx-auto max-w-3xl"><header className="mb-4 flex items-center gap-2">{view && <><img className="account-avatar" src={face.src} alt="" width={28} height={28}/><strong>{face.name}</strong></>}<small>Gemini</small></header>
      {view?.rows.map((r,i) => <article key={i} className="mb-4"><small className="text-[var(--text-muted)]">{r.kind === 'user' ? '나' : r.kind === 'assistant' ? face.name : r.kind === 'tool' ? '도구' : r.kind === 'thought' ? '생각' : '계획'}{r.status && ` · ${r.status}`}</small><div className="whitespace-pre-wrap break-words">{r.text}</div></article>)}
      {view?.permissions.map(p => <fieldset key={p.id} className="mb-4"><legend>권한 요청: {p.title}</legend>
        {p.detail && <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words">{p.detail}</pre>}
        <div className="mt-2 flex flex-wrap gap-2">{p.options.map(o => <ActionButton key={o.optionId} type="button" size="small" variant="neutralOutline" disabled={pending} onClick={() => void run(() => act({ action:'answer', request:p.id, option:o.optionId }))}>{o.name}</ActionButton>)}
          <ActionButton type="button" size="small" variant="neutralWeak" disabled={pending} onClick={() => void run(() => act({ action:'answer', request:p.id, option:null }))}>요청 취소</ActionButton>
        </div></fieldset>)}
      </div></div>
    <form className="chat-composer" style={{ margin: '0 auto', width: '100%', maxWidth: 800, padding: '8px 16px 12px' }} onSubmit={e => { e.preventDefault(); if (!pending && view && !view.busy) void submit(); }}>
      {(error || view?.error) && <div role="alert">{error || view?.error}</div>}
      <div className="chat-composer-field flex items-center gap-2" style={{ padding: '10px 14px', borderRadius: 'var(--seed-radius-r3)', background: 'var(--bg-raised)' }}>
        <textarea aria-label="Gemini 메시지" placeholder="메시지 입력" className="chat-composer-textarea min-w-0 flex-1" style={{ resize:'none', background:'transparent' }} rows={2} value={text} disabled={pending}
          onChange={e => setText(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); if (!pending && view && !view.busy && (text.trim() || files.length)) e.currentTarget.form?.requestSubmit(); } }}/>
        {view?.busy
          ? <ActionButton type="button" variant="neutralWeak" size="small" disabled={pending} onClick={() => void run(() => act({ action:'cancel' }))}>응답 중지</ActionButton>
          : <ActionButton type="submit" variant="neutralSolid" size="small" disabled={!view || pending || (!text.trim() && !files.length)}>보내기</ActionButton>}
      </div>
      <div className="flex items-center gap-2 py-1"><input ref={upload} type="file" multiple hidden onChange={e => setFiles(Array.from(e.target.files ?? []))}/><ActionButton type="button" variant="neutralWeak" size="small" disabled={pending} onClick={() => upload.current?.click()}>파일 첨부</ActionButton><small>{files.map(f => f.name).join(', ')}</small></div>
    </form></section>;
}
