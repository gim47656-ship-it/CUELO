import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { getAgentDir } from '@oh-my-pi/pi-utils';
import type { SessionInfo } from './types';
import { AcpChat } from './agy-acp';
import { isAgyId } from './agy-chat';
import { readCharacterMode } from './character-mode';
import { getAllowedFileRoots, isExistingFilePathAllowed } from './file-access';

type Entry = { info: SessionInfo; native: string; office: boolean };
const root = () => join(getAgentDir(), 'cuelo-agy-sessions');
const state = globalThis as typeof globalThis & { __cueloAgy?: Map<string, Promise<AcpChat>> };
const live = state.__cueloAgy ??= new Map<string, Promise<AcpChat>>();
const retryState = globalThis as typeof globalThis & { __agyRetry?: Map<string, { delay: number; until: number }> };
const retry = retryState.__agyRetry ??= new Map<string, { delay: number; until: number }>();
export function agyRetryDelay(id: string, now = Date.now()) { return Math.max(0, (retry.get(id)?.until ?? 0) - now); }
function save(e: Entry) {
  mkdirSync(root(), { recursive: true, mode: 0o700 });
  const file = join(root(), e.info.id); const tmp = file + '.tmp';
  writeFileSync(tmp, JSON.stringify(e), { mode: 0o600 }); renameSync(tmp, file);
}
function entry(id: string): Entry {
  if (!isAgyId(id)) throw new Error('잘못된 Gemini 세션');
  const e = JSON.parse(readFileSync(join(root(), id), 'utf8')) as Entry;
  if (e?.info?.id !== id || typeof e.info.cwd !== 'string' || typeof e.info.modified !== 'string' || typeof e.native !== 'string' || !e.native) throw new Error('잘못된 Gemini 세션 기록');
  return e;
}
export function agyList(): SessionInfo[] {
  let files: string[];
  try { files = readdirSync(root()); } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('Gemini session directory is unreadable');
    return [];
  }
  const sessions: SessionInfo[] = [];
  for (const id of files.filter(isAgyId)) {
    try { sessions.push(entry(id).info); }
    catch { console.warn(`Ignoring unreadable Gemini session ${id}`); }
  }
  return sessions;
}
async function start(e: Entry, resume: boolean) {
  if (!isExistingFilePathAllowed(e.info.cwd, await getAllowedFileRoots())) throw new Error('Access denied');
  const client = new AcpChat(e.info.cwd, e.office);
  const onStop = () => {
    if (!client.closed) return;
    live.delete(e.info.id); client.listeners.delete(onStop);
    if (client.crashed && resume) {
      const now = Date.now(), previous = retry.get(e.info.id);
      const delay = previous && now < previous.until + 60000 ? Math.min(60000, previous.delay * 2) : 2000;
      retry.set(e.info.id, { delay, until: now + delay });
    } else retry.delete(e.info.id);
  };
  client.listeners.add(onStop);
  try { e.native = await client.open(resume ? e.native : undefined); if (!resume) save(e); return client; }
  catch (err) { client.stop(String(err)); throw err; }
}
export async function createAgy(cwd: string) {
  const id = `agy-${randomUUID()}`, now = new Date().toISOString();
  const e: Entry = { native: '', office: readCharacterMode(getAgentDir()) === 'office', info: { id, cwd, created: now, modified: now, path: '', firstMessage: '', messageCount: 0, name: 'Gemini' } };
  const opening = start(e, false); live.set(id, opening);
  try { await opening; return e.info; } catch (err) { live.delete(id); throw err; }
}
export async function getAgy(id: string) {
  const existing = live.get(id);
  if (existing) return existing;
  if (agyRetryDelay(id)) throw new Error('Gemini 재연결을 잠시 기다려 줘.');
  const opening = start(entry(id), true);
  live.set(id, opening);
  try { return await opening; } catch (err) { if (live.get(id) === opening) live.delete(id); throw err; }
}
export function noteAgyPrompt(id: string, text: string) {
  const e = entry(id); if (!e.info.messageCount) { e.info.firstMessage = text.slice(0, 200); e.info.name = undefined; }
  e.info.modified = new Date().toISOString(); e.info.messageCount++; save(e);
}
