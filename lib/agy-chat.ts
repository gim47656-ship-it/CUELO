export const agyFace = (office: boolean) => office
  ? { name: 'PICHAI(피차이)', src: '/api/office-characters/pichai/avatar-photo.webp' }
  : { name: 'HIKARI(히카리)', src: '/avatars/hikari.webp' };
export const isAgyId = (id: string) => /^agy-[0-9a-f-]{36}$/.test(id);
export type Row = { kind: 'user' | 'assistant' | 'thought' | 'tool' | 'plan'; text: string; id?: string; status?: string };
export type Permission = { id: string; title: string; detail?: string; options: { optionId: string; name: string; kind: string }[] };
export type View = { rows: Row[]; permissions: Permission[]; busy: boolean; error: string; office: boolean };
export type Attachment = { name: string; mimeType: string; data: string };
type Obj = Record<string, unknown>;
export const object = (x: unknown): Obj => x && typeof x === 'object' && !Array.isArray(x) ? x as Obj : {};
export function applyUpdate(rows: Row[], update: Obj) {
  const type = update.sessionUpdate;
  if (type === 'tool_call' || type === 'tool_call_update') {
    if (typeof update.toolCallId !== 'string') return;
    let row = rows.find(r => r.kind === 'tool' && r.id === update.toolCallId);
    if (!row) { row = { kind: 'tool', id: update.toolCallId, text: update.toolCallId }; rows.push(row); }
    if (typeof update.title === 'string') row.text = update.title;
    if (typeof update.status === 'string') row.status = update.status;
  } else if (type === 'plan' && Array.isArray(update.entries)) {
    const text = update.entries.map(object).filter(e => typeof e.content === 'string').map(e => `${e.status}: ${e.content}`).join('\n');
    if (rows.at(-1)?.kind === 'plan') rows[rows.length - 1].text = text; else rows.push({ kind: 'plan', text });
  } else {
    const kind = type === 'agent_message_chunk' ? 'assistant' : type === 'agent_thought_chunk' ? 'thought' : type === 'user_message_chunk' ? 'user' : null;
    const c = object(update.content);
    if (!kind || c.type !== 'text' || typeof c.text !== 'string') return;
    if (rows.at(-1)?.kind === kind) rows[rows.length - 1].text += c.text; else rows.push({ kind, text: c.text });
  }
}
