// 사이드바 행 동작. 서버가 거절하면 호출자가 목록을 바꾸지 않도록 실패를 값으로 돌려준다.

export type SessionActionResult = { ok: true } | { ok: false; error: string };

async function request(id: string, init: RequestInit): Promise<SessionActionResult> {
  try {
    const res = await fetch(`/api/sessions/${encodeURIComponent(id)}`, init);
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export const deleteSession = (id: string) => request(id, { method: "DELETE" });

export const setSessionArchived = (id: string, archived: boolean) => request(id, {
  method: "PATCH",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ archived }),
});
