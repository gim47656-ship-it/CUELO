import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { useInterpreterCall, historyWithout, stoppedTurnLines } from "./useInterpreterCall.ts";
import { findTranslatorLanguage } from "../../lib/translator-languages.ts";

// The turn order of the 2026-10-26 Codex replay where moderation stopped the K4 interpretation.
const before = [
  { id: 0, role: "user", text: "아, 이거 너무 비싸다. 3만 5천 원이라고요?" },
  { id: 1, role: "assistant", text: "Ôi, cái này đắt quá. Ba mươi lăm nghìn won á?" },
];
const stopped = [
  { id: 2, role: "user", text: "와, 진짜 배고파 죽겠다. 여기 뭐가 제일 맛있어" },
  { id: 3, role: "assistant", text: "Trời ơi, đói muốn chết luôn" },
  { id: 4, role: "assistant", text: "." },
];
const lines = (history) => history.map(({ role, text }) => `${role}: ${text}`);

describe("reconnecting after Codex stopped an interpretation", () => {
  test("the stopped turn is the last heard line and everything interpreted after it", () => {
    expect(stoppedTurnLines([...before, ...stopped])).toEqual(stopped);
    expect(stoppedTurnLines([{ id: 0, role: "assistant", text: "Xin chào." }])).toEqual([]);
  });

  test("only the stopped turns' own lines leave the history, never the same words said in other turns", () => {
    const yes = (id) => ({ id, role: "user", text: "네." });
    const ok = (id) => ({ id, role: "assistant", text: "Vâng." });
    // "네." is said and interpreted, then a "네." turn gets stopped, then "네." is said again.
    const firstStop = [yes(12), { id: 13, role: "assistant", text: "Dạ, đói muốn chết" }];
    const atFirstStop = [yes(10), ok(11), ...firstStop];
    const dropped = [...stoppedTurnLines(atFirstStop)];
    expect(lines(historyWithout(atFirstStop, dropped))).toEqual(["user: 네.", "assistant: Vâng."]);

    const secondStop = [{ id: 16, role: "user", text: "배고파 죽겠다" }, { id: 17, role: "assistant", text: "Đói muốn chết" }];
    const atSecondStop = [...atFirstStop, yes(14), ok(15), ...secondStop];
    dropped.push(...stoppedTurnLines(atSecondStop));
    expect(lines(historyWithout([...atSecondStop, yes(18)], dropped))).toEqual([
      "user: 네.", "assistant: Vâng.", "user: 네.", "assistant: Vâng.", "user: 네.",
    ]);
    expect(lines(historyWithout(before, []))).toEqual(lines(before));
  });
});

async function withCall(run, onReplace) {
  const saved = {
    window: globalThis.window, document: globalThis.document, navigator: globalThis.navigator,
    RTCPeerConnection: globalThis.RTCPeerConnection, EventSource: globalThis.EventSource, fetch: globalThis.fetch,
  };
  const offers = [];
  const peers = [];
  const ended = [];
  const requested = [];
  const attached = [];
  const microphones = [];
  class Peer {
    iceGatheringState = "complete";
    closed = false;
    constructor() { peers.push(this); }
    addTransceiver() {
      return { sender: { async replaceTrack(track) {
        attached.push(track);
        await onReplace?.(track);
      } } };
    }
    async createOffer() { return { type: "offer", sdp: "offer" }; }
    async setLocalDescription(value) { this.localDescription = value; }
    async setRemoteDescription() {}
    close() { this.closed = true; }
  }
  globalThis.window = { setTimeout: () => 1, clearTimeout() {}, clearInterval() {} };
  globalThis.document = { createElement: () => ({ remove() {} }) };
  globalThis.navigator = { mediaDevices: { async getUserMedia({ audio }) {
    requested.push(audio);
    const raw = {
      readyState: "live", getSettings: () => ({ noiseSuppression: true }),
      stop() { this.readyState = "ended"; },
    };
    microphones.push(raw);
    return { getTracks: () => [raw], getAudioTracks: () => [raw] };
  } } };
  globalThis.RTCPeerConnection = Peer;
  globalThis.EventSource = class { close() {} };
  globalThis.fetch = async (url, init) => {
    if (init?.method === "DELETE") { ended.push(url); return new Response(); }
    offers.push(JSON.parse(init.body));
    return Response.json({ callId: `call-${offers.length}`, sdp: "answer" });
  };
  let controller;
  function Harness({ children }) {
    return children(useInterpreterCall({ onTranscript() {}, getHistory: () => [], onReconnect() {} }));
  }
  const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((resolve) => setImmediate(resolve)); };
  try {
    renderToString(createElement(Harness, null, (value) => { controller = value; return null; }));
    const ko = findTranslatorLanguage("ko");
    const vi = findTranslatorLanguage("vi");
    await run({ controller, ko, vi, settle, offers, peers, ended, requested, attached, microphones });
  } finally {
    controller?.stop();
    Object.assign(globalThis, saved);
  }
}

test("a lost raw microphone ends the call and Start attaches fresh unprocessed input by default", () =>
  withCall(async ({ controller, ko, vi, settle, peers, ended, requested, attached, microphones }) => {
    controller.start(ko, vi, {});
    await settle();
    expect(requested).toEqual([{ echoCancellation: true, noiseSuppression: true, autoGainControl: true }]);
    expect(attached[0]).toBe(microphones[0]);
    const first = microphones[0];
    first.readyState = "ended";
    const end = first.onended;
    end();
    await settle();
    expect(peers[0].closed).toBe(true);
    expect(ended).toEqual(["/api/live/call/call-1"]);
    expect(microphones).toHaveLength(1);
    controller.start(ko, vi, {});
    await settle();
    end();
    expect(peers[1].closed).toBe(false);
    expect(attached[1]).toBe(microphones[1]);
    expect(attached[1].readyState).toBe("live");
    controller.stop();
    expect(attached[1].readyState).toBe("ended");
    expect(attached[1].onended).toBeNull();
  }));

test("Start does not wait for an interrupted swap on the unplugged microphone's peer", async () => {
  const swap = Promise.withResolvers();
  let first = true;
  try {
    await withCall(async ({ controller, ko, vi, settle, peers, attached, microphones }) => {
      controller.start(ko, vi, {});
      await settle();
      microphones[0].onended();
      controller.start(ko, vi, {});
      await settle();
      expect(attached).toHaveLength(2);
      expect(attached[1]).toBe(microphones[1]);
      swap.reject(new Error("peer closed"));
      await settle();
      expect(peers[1].closed).toBe(false);
      expect(attached[1].readyState).toBe("live");
    }, () => {
      if (!first) return;
      first = false;
      return swap.promise;
    });
  } finally {
    swap.resolve();
  }
});

test("preparing after a partner setting change replaces the call with the current address profile", () =>
  withCall(async ({ controller, ko, vi, settle, offers, peers, ended }) => {
    const profile = { gender: "male", partnerGender: "female", partnerAge: "older" };
    controller.prepare(ko, vi, profile);
    await settle();
    controller.prepare(ko, vi, { ...profile });
    await settle();
    expect(offers.map((offer) => offer.context.profile)).toEqual([profile]);
    const younger = { ...profile, partnerAge: "younger" };
    controller.prepare(ko, vi, younger);
    await settle();
    const male = { ...younger, partnerGender: "male" };
    controller.prepare(ko, vi, male);
    await settle();
    expect(offers.map((offer) => offer.context.profile)).toEqual([profile, younger, male]);
    expect(ended).toEqual(["/api/live/call/call-1", "/api/live/call/call-2"]);
    expect(peers.map((peer) => peer.closed)).toEqual([true, true, false]);
  }));
