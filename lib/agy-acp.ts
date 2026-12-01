import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { applyUpdate, object, type Attachment, type Permission, type View } from './agy-chat';

type Obj = Record<string, unknown>;
type Id = string | number;
/** Only the host paths and locale needed by the unmodified CLI. Never copy server auth or agent configuration. */
export function agyEnvironment(source: Readonly<Record<string, string | undefined>>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { NODE_ENV:'production' }; // Fixed, never inherited from the web server.
  for (const key of ['HOME', 'PATH', 'USER', 'LANG', 'TERM', 'DISPLAY', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR', 'LC_ALL', 'LC_CTYPE', 'LC_MESSAGES', 'LC_TIME', 'LC_COLLATE', 'LC_NUMERIC', 'LC_MONETARY']) {
    if (source[key] !== undefined) env[key] = source[key];
  }
  return env;
}

// The launcher forwards signals to Next, which owns termination. Add no competing signal handler.
const host = globalThis as typeof globalThis & { __agyChildren?: Set<ReturnType<typeof spawn>> };
function track(child: ReturnType<typeof spawn>) {
  if (!host.__agyChildren) {
    const children = host.__agyChildren = new Set<ReturnType<typeof spawn>>();
    process.once('exit', () => { for (const c of children) c.kill('SIGKILL'); });
  }
  host.__agyChildren.add(child);
  child.once('close', () => host.__agyChildren?.delete(child));
}
export class AcpChat {
  readonly view: View;
  readonly listeners = new Set<() => void>();
  private readonly child;
  private readonly pending = new Map<number, { resolve: (value: Obj) => void; reject: (err: Error) => void }>();
  private readonly requests = new Map<string, Id>();
  private next = 0;
  private sid = '';
  private caps: Obj = {};
  closed = false;
  crashed = false;
  private subscribers = 0;
  private idle?: NodeJS.Timeout;
  constructor(readonly cwd: string, office: boolean, executable = 'agy', args = ['acp'], private readonly idleMs = 600_000) {
    this.view = { rows: [], permissions: [], busy: false, error: '', office };
    this.child = spawn(executable, args, { cwd, env: agyEnvironment(process.env), stdio: ['pipe', 'pipe', 'ignore'] });
    track(this.child);
    const crash = (message: string) => { if (!this.closed) { this.crashed = true; this.stop(message); } };
    this.child.on('error', e => crash(e.message));
    this.child.stdin.on('error', e => crash(e.message));
    this.child.on('exit', () => crash('Gemini 연결이 종료됐어.'));
    createInterface({ input: this.child.stdout }).on('line', line => {
      try { this.receive(object(JSON.parse(line))); } catch { crash('잘못된 ACP 응답'); }
    });
  }
  private scheduleIdle() {
    clearTimeout(this.idle);
    if (!this.closed && !this.subscribers && !this.view.busy) this.idle = setTimeout(() => this.stop('유휴 연결 종료'), this.idleMs).unref();
  }
  subscribe(listener: () => void) {
    this.subscribers++; this.listeners.add(listener); clearTimeout(this.idle);
    return () => { if (this.listeners.delete(listener)) { this.subscribers--; this.scheduleIdle(); } };
  }
  notify() { for (const listener of this.listeners) listener(); }
  stop(message: string) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.idle);
    this.child.kill('SIGKILL');
    for (const p of this.pending.values()) p.reject(new Error(message));
    this.pending.clear(); this.requests.clear(); this.view.permissions = []; this.view.busy = false;
    this.view.error = message; this.notify();
  }
  private send(msg: Obj) { if (this.closed) throw new Error('Gemini 연결이 종료됐어.'); this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n'); }
  private call(method: string, params: Obj) {
    return new Promise<Obj>((resolve, reject) => {
      const id = ++this.next; this.send({ id, method, params }); this.pending.set(id, { resolve, reject });
    });
  }
  private receive(msg: Obj) {
    if (msg.jsonrpc !== '2.0') throw new Error('Invalid ACP version');
    if (!msg.method && typeof msg.id === 'number') {
      const p = this.pending.get(msg.id); if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(String(object(msg.error).message ?? 'ACP error'))); else p.resolve(object(msg.result));
      return;
    }
    const params = object(msg.params);
    if (msg.method === 'session/update' && this.sid && params.sessionId === this.sid) { applyUpdate(this.view.rows, object(params.update)); this.notify(); return; }
    if (typeof msg.id !== 'number' && typeof msg.id !== 'string') return;
    if (msg.method === 'session/request_permission' && this.view.busy && params.sessionId === this.sid && Array.isArray(params.options)) {
      const id = randomUUID();
      const options: Permission['options'] = [];
      for (const item of params.options.map(object)) {
        if (typeof item.name === 'string' && typeof item.optionId === 'string' && typeof item.kind === 'string') options.push({ name: item.name, optionId: item.optionId, kind: item.kind });
      }
      this.requests.set(id, msg.id);
      const tool = object(params.toolCall);
      this.view.permissions.push({ id, options, title: String(tool.title ?? '도구 실행'), detail: JSON.stringify(tool.rawInput ?? tool.locations, null, 2) }); this.notify(); return;
    }
    this.send({ id: msg.id, error: { code: -32601, message: 'Unsupported ACP request' } });
  }
  async open(previous?: string) {
    const timeout = setTimeout(() => this.stop('Gemini 연결 시간 초과'), 30000);
    try {
      const init = await this.call('initialize', { protocolVersion: 1, clientCapabilities: {} });
      if (init.protocolVersion !== 1) throw new Error('지원하지 않는 ACP 버전');
      const capabilities = object(init.agentCapabilities); this.caps = object(capabilities.promptCapabilities);
      const base = { cwd: this.cwd, mcpServers: [] };
      if (previous) {
        if (capabilities.loadSession !== true) throw new Error('이 Gemini 버전은 종료한 세션을 다시 열 수 없어.');
        this.sid = previous; await this.call('session/load', { ...base, sessionId: previous });
      } else {
        const result = await this.call('session/new', base);
        if (typeof result.sessionId !== 'string' || !result.sessionId) throw new Error('Missing ACP session ID');
        this.sid = result.sessionId;
      }
      this.scheduleIdle();
      return this.sid;
    } catch (e) { this.stop(e instanceof Error ? e.message : String(e)); throw e; } finally { clearTimeout(timeout); }
  }
  submit(text: string, attachments: Attachment[]) {
    if (!this.sid || this.closed || this.view.busy) throw new Error('지금은 메시지를 보낼 수 없어.');
    if (!text.trim() && !attachments.length) throw new Error('빈 메시지');
    const prompt: Obj[] = text ? [{ type: 'text', text }] : [];
    for (const a of attachments) {
      if (a.mimeType.startsWith('image/') && this.caps.image === true) prompt.push({ type: 'image', mimeType: a.mimeType, data: a.data });
      else if (a.mimeType.startsWith('audio/') && this.caps.audio === true) prompt.push({ type: 'audio', mimeType: a.mimeType, data: a.data });
      else if (this.caps.embeddedContext === true) prompt.push({ type: 'resource', resource: { uri: `attachment:///${encodeURIComponent(a.name)}`, mimeType: a.mimeType, blob: a.data } });
      else throw new Error(`Gemini가 지원하지 않는 첨부 형식: ${a.mimeType}`);
    }
    this.view.rows.push({ kind: 'user', text: [text, ...attachments.map(a => a.name)].filter(Boolean).join('\n') });
    clearTimeout(this.idle);
    this.view.busy = true; this.view.error = ''; this.notify();
    void this.call('session/prompt', { sessionId: this.sid, prompt }).catch(e => { this.view.error = String(e.message); }).finally(() => {
      this.view.busy = false; this.requests.clear(); this.view.permissions = []; this.scheduleIdle(); this.notify();
    });
  }
  answer(key: string, option: string | null) {
    const id = this.requests.get(key), req = this.view.permissions.find(p => p.id === key);
    if (id === undefined || !req || (option !== null && !req.options.some(o => o.optionId === option))) throw new Error('유효하지 않은 권한 선택');
    this.send({ id, result: { outcome: option === null ? { outcome: 'cancelled' } : { outcome: 'selected', optionId: option } } });
    this.requests.delete(key); this.view.permissions = this.view.permissions.filter(p => p !== req); this.notify();
  }
  cancel() { if (this.view.busy) { for (const key of this.requests.keys()) this.answer(key, null); this.send({ method: 'session/cancel', params: { sessionId: this.sid } }); } }
}
