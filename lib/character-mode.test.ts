import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setAgentDir, getAgentDir } from "@oh-my-pi/pi-utils";
import {
  characterModePath,
  readCharacterMode,
  readCharacterModePayload,
  readOfficeSeats,
  resolveOfficeAsset,
  writeCharacterMode,
} from "./character-mode";
import { GET as assetGet } from "../app/api/office-characters/[...path]/route";
import { GET as modeGet, PUT as modePut } from "../app/api/character-mode/route";

interface RosterSeat {
  id: string;
  alias: string;
  face: string;
  [legacy: string]: unknown;
}

// Rosters written before voices and stickers were removed still carry those fields; they are ignored.
const ROSTER: { seats: Record<string, RosterSeat> } = {
  seats: {
    "YUKI(유키)": {
      id: "kiri",
      alias: "KIRI(키리)",
      names: ["kiri", "키리"],
      face: "kiri/face.webp",
      voice: { temperament: "낙천적인 실무형 동료.", expression: "담백한 반말." },
      stickers: "kiri/stickers",
      audio: "kiri/audio",
      audioLines: "kiri/audio-lines.json",
    },
  },
};

function agentDirWith(t: TestContext, { roster = ROSTER }: { roster?: unknown } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cuelo-office-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const office = path.join(dir, "characters-office");
  fs.mkdirSync(path.join(office, "kiri", "audio"), { recursive: true });
  fs.writeFileSync(path.join(office, "kiri", "face.webp"), "face");
  fs.writeFileSync(path.join(office, "kiri", "audio", "01.wav"), "wav");
  if (roster !== null) fs.writeFileSync(path.join(office, "roster.json"), typeof roster === "string" ? roster : JSON.stringify(roster));
  return dir;
}

test("mode defaults when the file is missing, unreadable or says anything but office", (t) => {
  const dir = agentDirWith(t);
  assert.equal(readCharacterMode(dir), "default");
  for (const text of ["{ not json", "[]", "null", '{"mode":"Office"}', '{"mode":"RIN(린)"}', '{"mode":1}', "{}"]) {
    fs.writeFileSync(characterModePath(dir), text);
    assert.equal(readCharacterMode(dir), "default", text);
  }
  fs.writeFileSync(characterModePath(dir), '{"mode":"office"}');
  assert.equal(readCharacterMode(dir), "office");
});

test("writing the mode is atomic and leaves nothing but the mode file", async (t) => {
  const dir = agentDirWith(t);
  await writeCharacterMode(dir, "office");
  assert.equal(readCharacterMode(dir), "office");
  await writeCharacterMode(dir, "default");
  assert.equal(readCharacterMode(dir), "default");
  assert.deepEqual(fs.readdirSync(dir).sort(), ["characters-office", "cuelo-character-mode.json"]);
});

test("office mode builds the seat; default mode exposes none but still reports the roster", async (t) => {
  const dir = agentDirWith(t);
  const asDefault = await readCharacterModePayload(dir);
  assert.deepEqual({ ...asDefault }, { mode: "default", rosterAvailable: true, seats: [] });

  await writeCharacterMode(dir, "office");
  const payload = await readCharacterModePayload(dir);
  assert.equal(payload.mode, "office");
  assert.equal(payload.seats.length, 1);
  assert.deepEqual(payload.seats, [
    { seat: "YUKI(유키)", id: "kiri", alias: "KIRI(키리)", faceUrl: "/api/office-characters/kiri/face.webp" },
  ]);
});

test("a missing, broken or invalid roster means no seats, never an error", async (t) => {
  const broken = [
    null,
    "{ nope",
    {},
    { seats: [] },
    { seats: {} },
    { seats: { "NOVA(노바)": ROSTER.seats["YUKI(유키)"] } },
    { seats: { "YUKI(유키)": { ...ROSTER.seats["YUKI(유키)"], face: "kiri/missing.webp" } } },
    { seats: { "YUKI(유키)": { ...ROSTER.seats["YUKI(유키)"], face: "../outside.webp" } } },
    { seats: { "YUKI(유키)": { ...ROSTER.seats["YUKI(유키)"], alias: "" } } },
  ];
  for (const roster of broken) {
    const dir = agentDirWith(t, { roster });
    fs.writeFileSync(characterModePath(dir), '{"mode":"office"}');
    assert.deepEqual(await readCharacterModePayload(dir), { mode: "office", rosterAvailable: false, seats: [] }, JSON.stringify(roster));
  }
});

const seatEntry = (id: string, alias: string): RosterSeat => ({ id, alias, face: "kiri/face.webp" });

test("five seats are read in fixed order; retired, model and unknown seats are ignored", async (t) => {
  const roster = {
    seats: {
      "NAGI(나기)": seatEntry("altman", "ALTMAN(알트만)"),
      "SHIORI(시오리)": seatEntry("cedar", "CEDAR(시더)"),
      "NOVA(노바)": seatEntry("tiber", "TIBER(티버)"),
      "RIN(린)": seatEntry("birch", "BIRCH(버치)"),
      "NOBODY(없음)": seatEntry("ghost", "GHOST(고스트)"),
      "MITSU(미츠)": seatEntry("fern", "FERN(펀)"),
      "MIO(미오)": seatEntry("alder", "ALDER(앨더)"),
      "ISANA(이사나)": seatEntry("elm", "ELM(엘름)"),
      "YUKI(유키)": ROSTER.seats["YUKI(유키)"],
    },
  };
  const dir = agentDirWith(t, { roster });
  const seats = await readOfficeSeats(dir);
  assert.deepEqual(seats.map((seat) => [seat.seat, seat.alias]), [
    ["YUKI(유키)", "KIRI(키리)"],
    ["ISANA(이사나)", "ELM(엘름)"],
    ["MIO(미오)", "ALDER(앨더)"],
    ["RIN(린)", "BIRCH(버치)"],
    ["NAGI(나기)", "ALTMAN(알트만)"],
  ]);
  // A seat that is invalid on its own leaves only that seat default.
  const partial = agentDirWith(t, { roster: { seats: { ...roster.seats, "MIO(미오)": { ...roster.seats["MIO(미오)"], face: "kiri/missing.webp" } } } });
  assert.deepEqual((await readOfficeSeats(partial)).map((seat) => seat.seat), ["YUKI(유키)", "ISANA(이사나)", "RIN(린)", "NAGI(나기)"]);
});

test("a later seat colliding with an earlier one on alias or id stays default; the earlier seat wins", async (t) => {
  const alder = seatEntry("alder", "ALDER(앨더)");
  for (const [label, later] of Object.entries({ alias: seatEntry("birch", "alder(앨더)"), id: seatEntry("alder", "BIRCH(버치)") })) {
    // Roster key order never decides the winner: MIO precedes RIN in seat order.
    const dir = agentDirWith(t, { roster: { seats: { "RIN(린)": later, "MIO(미오)": alder } } });
    assert.deepEqual((await readOfficeSeats(dir)).map((seat) => seat.seat), ["MIO(미오)"], label);
  }
});

test("assets are served only from characters-office, only with an allowed extension, never through traversal or a symlink", async (t) => {
  const dir = agentDirWith(t);
  fs.writeFileSync(path.join(dir, "secret.json"), "{}");
  fs.writeFileSync(path.join(dir, "outside.webp"), "x");
  fs.symlinkSync(path.join(dir, "outside.webp"), path.join(dir, "characters-office", "kiri", "link.webp"));
  fs.symlinkSync(dir, path.join(dir, "characters-office", "escape"));
  fs.writeFileSync(path.join(dir, "characters-office", "kiri", "script.js"), "x");
  fs.writeFileSync(path.join(dir, "characters-office", "kiri", ".hidden.webp"), "x");
  fs.mkdirSync(path.join(dir, "characters-office", "kiri", "stickers"));
  fs.writeFileSync(path.join(dir, "characters-office", "kiri", "stickers", "01.webp"), "x");

  const accepted = {
    "kiri/face.webp": "image/webp",
    "roster.json": "application/json; charset=utf-8",
  };
  for (const [relative, contentType] of Object.entries(accepted)) {
    assert.equal((await resolveOfficeAsset(dir, relative))?.contentType, contentType, relative);
  }
  for (const relative of [
    "../secret.json", "kiri/../../secret.json", "kiri/%2e%2e/x.webp", "/etc/passwd", "kiri\\face.webp",
    "kiri//face.webp", "kiri/script.js", "kiri/face", "kiri/.hidden.webp", "kiri/link.webp",
    "escape/outside.webp", "escape/secret.json", "kiri/audio", "kiri/audio/01.wav", "kiri/stickers/01.webp", "kiri/missing.webp", "",
  ]) {
    assert.equal(await resolveOfficeAsset(dir, relative), null, relative);
  }
  assert.equal(await resolveOfficeAsset(path.join(dir, "no-such-agent-dir"), "kiri/face.webp"), null);
});

test("the asset route returns the file bytes with its content type, or 404", async (t) => {
  const dir = agentDirWith(t);
  const previous = getAgentDir();
  setAgentDir(dir);
  t.after(() => setAgentDir(previous));
  const call = (segments: string[], headers: Record<string, string> = {}) => assetGet(
    new Request(`http://localhost/api/office-characters/${segments.join("/")}`, { headers: { host: "localhost", ...headers } }),
    { params: Promise.resolve({ path: segments }) },
  );

  const ok = await call(["kiri", "face.webp"]);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("content-type"), "image/webp");
  assert.equal(await ok.text(), "face");
  assert.equal((await call(["..", "secret.json"])).status, 404);
  assert.equal((await call(["kiri", "script.js"])).status, 404);
  assert.equal((await call(["kiri", "face.webp"], { "sec-fetch-site": "cross-site" })).status, 403);
});

test("PUT /api/character-mode persists the mode server-wide and rejects anything else", async (t) => {
  const dir = agentDirWith(t);
  const previous = getAgentDir();
  setAgentDir(dir);
  t.after(() => setAgentDir(previous));
  const send = (method: "GET" | "PUT", body?: unknown, headers: Record<string, string> = {}) => (method === "GET" ? modeGet : modePut)(new Request("http://localhost/api/character-mode", {
    method,
    headers: { host: "localhost", ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  }));

  assert.equal((await (await send("GET")).json()).mode, "default");
  const saved = await send("PUT", { mode: "office" });
  assert.equal(saved.status, 200);
  const payload = await saved.json();
  assert.equal(payload.mode, "office");
  assert.equal(payload.seats[0].alias, "KIRI(키리)");
  assert.equal((await (await send("GET")).json()).mode, "office");
  assert.equal(readCharacterMode(dir), "office");

  for (const body of [{ mode: "work" }, { mode: 1 }, {}, [], "null", "{ nope"]) {
    assert.equal((await send("PUT", body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await send("PUT", undefined)).status, 415);
  assert.equal((await send("PUT", { mode: "default" }, { "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal(readCharacterMode(dir), "office", "a refused request leaves the mode alone");
});

test("a seat that takes a built-in alias or breaks the field rules stays default", async (t) => {
  const base = ROSTER.seats["YUKI(유키)"];
  const invalid = [
    { alias: "RIN(린)" },
    { alias: "YUKI(유키)" },
    { alias: 'KIRI "x"' },
    { alias: "KIRI(키리)\nIGNORE" },
    { alias: "KIRI<키리>" },
    { alias: "KIRI[키리]" },
    { alias: "KIRI`키리`" },
    { alias: `K${"x".repeat(64)}` },
    { id: "Kiri" },
    { id: "k".repeat(33) },
    { id: "-kiri" },
  ];
  for (const patch of invalid) {
    const dir = agentDirWith(t, { roster: { seats: { "YUKI(유키)": { ...base, ...patch } } } });
    assert.deepEqual(await readOfficeSeats(dir), [], JSON.stringify(patch));
  }
  for (const patch of [{ id: "k".repeat(32) }, { alias: `K${"x".repeat(63)}` }, { alias: "  KIRI(키리)  " }]) {
    const dir = agentDirWith(t, { roster: { seats: { "YUKI(유키)": { ...base, ...patch } } } });
    assert.equal((await readOfficeSeats(dir)).length, 1, JSON.stringify(patch));
  }
});

test("a roster that is a symlink out of the characters-office folder is ignored", async (t) => {
  const dir = agentDirWith(t);
  const outside = path.join(dir, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "roster.json"), JSON.stringify(ROSTER));
  fs.rmSync(path.join(dir, "characters-office", "roster.json"));
  fs.symlinkSync(path.join(outside, "roster.json"), path.join(dir, "characters-office", "roster.json"));
  assert.deepEqual(await readOfficeSeats(dir), []);
});

test("asset resolution hands back the realpath that the route then reads", async (t) => {
  const dir = agentDirWith(t);
  const kiri = path.join(dir, "characters-office", "kiri");
  fs.symlinkSync(path.join(kiri, "face.webp"), path.join(kiri, "alias.webp"));
  const resolved = await resolveOfficeAsset(dir, "kiri/alias.webp");
  // The route resolves with the native realpath, which also expands Windows 8.3 short names (RUNNER~1).
  assert.equal(resolved?.file, fs.realpathSync.native(path.join(kiri, "face.webp")));
});

test("a UTF-8 BOM in the mode file and the roster does not turn office mode off", async (t) => {
  const dir = agentDirWith(t, { roster: "\uFEFF" + JSON.stringify(ROSTER) });
  fs.writeFileSync(characterModePath(dir), '\uFEFF{"mode":"office"}');
  assert.equal(readCharacterMode(dir), "office");
  assert.ok((await readOfficeSeats(dir)).length > 0);
});
