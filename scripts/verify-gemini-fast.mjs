// Opt-in: uses the configured Gemini key and two short synthetic utterances.
// Linux: requires the installed ego-lite AppImage, system Chromium, Node, ffmpeg and ACL/NSS tools.
// GEMINI_SMOKE_NO_SANDBOX=1 is only for a disposable local run on a host without a Chromium sandbox.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { access, copyFile, mkdtemp, mkdir, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const root = import.meta.dir + '/..';
const rate = 16000;
const leadMs = 10000;
const gapMs = 4600; // Leave room for the first translation and the speaker-to-mic echo tail.
const silence = (ms) => Buffer.alloc(rate * ms / 500);
const clips = [['ko', '이거 하나에 얼마예요?'], ['ja', 'お水を二杯ください。']];
const marker = 'GEMINI_SMOKE_JSON ';
const systemEnv = { PATH: '/usr/bin:/bin', LC_ALL: 'C' };

async function makeMicFile(dir, env, ffmpeg, signal, track) {
  const recordings = await Promise.allSettled(clips.map(async ([tl, q]) => {
    const params = new URLSearchParams({ ie: 'UTF-8', client: 'tw-ob', tl, q });
    const response = await fetch(`https://translate.google.com/translate_tts?${params}`, { signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]) });
    assert(response.ok, `synthetic ${tl} audio unavailable (${response.status})`);
    const mp3 = join(dir, `${tl}.mp3`);
    await writeFile(mp3, Buffer.from(await response.arrayBuffer()));
    const decoder = track(ffmpeg, ['-loglevel', 'error', '-nostdin', '-i', mp3, '-ac', '1', '-ar', String(rate), '-f', 's16le', '-'],
      { env, stdio: ['ignore', 'pipe', 'ignore'] });
    const output = async () => {
      const chunks = [];
      for await (const chunk of decoder.child.stdout) chunks.push(chunk);
      return Buffer.concat(chunks);
    };
    const [exitCode, bytes] = await bounded(Promise.all([decoder.exited, output()]), signal, 4000);
    assert(exitCode === 0 && bytes.length > rate && bytes.length < rate * 8, `invalid synthetic ${tl} clip`);
    return bytes;
  }));
  const audio = recordings.map((result) => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
  signal.throwIfAborted();
  const pcm = Buffer.concat([silence(leadMs), audio[0], silence(gapMs), audio[1], silence(8000)]);
  const wav = Buffer.alloc(44);
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + pcm.length, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write('data', 36); wav.writeUInt32LE(pcm.length, 40);
  const file = join(dir, 'mic.wav');
  await writeFile(file, Buffer.concat([wav, pcm]));
  return { file, durations: audio.map((bytes) => bytes.length * 500 / rate) };
}

// Full phrases, not keyword presence: e.g. 선물 (gift) is not 물 (water).
export function matchesClips(ja, ko) {
  const clean = (text) => text.normalize('NFKC').replace(/\s/g, '');
  // これは already singles out this item; Japanese can omit the explicit counter.
  return /^これ(?:は|が)?(?:(?:1|一)(?:つ|個)(?:で|は|が)?)?(?:お?(?:いくら|幾ら)|何円)(?:ですか)?[?。]?$/.test(clean(ja)) &&
    /^(?:물|생수)(?:을)?(?:두|2)(?:잔|컵)(?:을)?(?:주세요|주십시오|주실래요|주시겠어요|주실수있나요|부탁합니다|부탁드립니다)[.!?。]?$/.test(clean(ko));
}

async function scenario(task, url, nonce, durations, leadMs, gapMs, marker, matchesClips) {
  const page = (await task.pages())[0];
  const engine = 'select:has(option[value="fast"])';
  const call = '.translator-call-button';
  const check = (condition, why) => { if (!condition) throw Error(why); };
  const speakersHidden = () => page.evaluate(() => !document.querySelector('button[data-speaker]'));
  let step = 'mount translator';
  let result;
  try {
    await page.goto(url);
    check(await page.evaluate(({ url, nonce }) =>
      location.href === url && document.querySelector('main[data-smoke-run]')?.dataset.smokeRun === nonce,
    { url, nonce }), 'did not reach the owned fixture');
    await page.waitForFunction(() => !!document.querySelector('.translator-call-button:not(:disabled)'), undefined, { timeout: 9000 });
    await page.evaluate(() => {
      const trace = window.__geminiFastSmoke = { audio: [], received: [], turn: [], acks: [], playback: [], feedback: [], tracks: [] };
      const media = navigator.mediaDevices;
      const open = media.getUserMedia.bind(media);
      const permission = new Promise((resolve) => { trace.releaseMic = resolve; });
      media.getUserMedia = async (constraints) => {
        await permission;
        trace.micAt = performance.now();
        // Test the app's echo guard independently of Chromium's voice DSP.
        const stream = await open({ ...constraints, audio: {
          ...constraints.audio, echoCancellation: false, noiseSuppression: false, autoGainControl: false,
        } });
        trace.tracks = stream.getAudioTracks();
        return stream;
      };
      const request = window.fetch;
      window.fetchRealForGeminiSmoke = request;
      window.fetch = (...args) => /^\/api\/live\/interpret(?:\/|$)/.test(String(args[0]))
        ? Promise.resolve(new Response(null, { status: 403 })) : request(...args);
      const connect = AudioNode.prototype.connect;
      const outputTaps = new WeakMap();
      let feedbackDelay;
      let feedbackTap;
      AudioNode.prototype.connect = function (destination, ...args) {
        const result = connect.call(this, destination, ...args);
        if (this instanceof MediaStreamAudioSourceNode && destination instanceof AudioWorkletNode && destination.numberOfInputs === 2) {
          const context = this.context;
          feedbackDelay = context.createDelay();
          feedbackDelay.delayTime.value = 0.08;
          const gain = context.createGain();
          gain.gain.value = 0.65;
          feedbackTap = context.createAnalyser();
          feedbackTap.fftSize = 512;
          connect.call(feedbackDelay, gain);
          connect.call(gain, feedbackTap);
          connect.call(gain, destination, 0, 0); // mix actual rendered translation into the mic input
        }
        if (this instanceof AudioBufferSourceNode && destination === this.context.destination) {
          const tap = this.context.createAnalyser();
          tap.fftSize = 512;
          connect.call(this, tap);
          outputTaps.set(this, tap);
          if (feedbackDelay) connect.call(this, feedbackDelay);
        }
        return result;
      };
      const disconnect = AudioNode.prototype.disconnect;
      AudioNode.prototype.disconnect = function (...args) {
        const result = disconnect.apply(this, args);
        if (args.length === 0 || args[0] === this.context.destination) outputTaps.delete(this);
        return result;
      };
      const start = AudioBufferSourceNode.prototype.start;
      AudioBufferSourceNode.prototype.start = function (...args) {
        const result = start.apply(this, args);
        const target = trace.target;
        const tap = outputTaps.get(this);
        if (target && tap && this.buffer?.sampleRate === 24000) {
          const samples = new Float32Array(tap.fftSize);
          const end = (args[0] ?? this.context.currentTime) + this.buffer.duration + 0.1;
          const observe = () => {
            if (outputTaps.get(this) !== tap || this.context.state !== 'running' || this.context.currentTime > end) return;
            tap.getFloatTimeDomainData(samples);
            if (samples.some((sample) => Math.abs(sample) > 0.02)) trace.playback.push({ target, at: performance.now() });
            else requestAnimationFrame(observe);
          };
          requestAnimationFrame(observe);
          const feedback = () => {
            if (!feedbackTap || this.context.state !== 'running' || this.context.currentTime > end + 0.08) return;
            if (this.context.currentTime < (args[0] ?? 0) + 0.08) { requestAnimationFrame(feedback); return; }
            feedbackTap.getFloatTimeDomainData(samples);
            if (samples.some((sample) => Math.abs(sample) > 0.02)) trace.feedback.push({ target, at: performance.now() });
            else requestAnimationFrame(feedback);
          };
          requestAnimationFrame(feedback);
        }
        return result;
      };
      const Socket = window.WebSocket;
      window.WebSocket = class extends Socket {
        constructor(...args) {
          super(...args);
          if (!new URL(this.url).pathname.endsWith('BidiGenerateContentConstrained')) return;
          this.addEventListener('message', ({ data }) => {
            const event = JSON.parse(typeof data === 'string' ? data : new TextDecoder().decode(data));
            trace.target = this.target;
            if (event.setupComplete) trace.acks.push(this.target);
            const content = event.serverContent;
            if (content?.modelTurn?.parts?.some(({ inlineData }) =>
              inlineData?.mimeType === 'audio/pcm;rate=24000' && inlineData.data)) {
              trace.received.push({ target: this.target, at: performance.now() });
            }
            for (const [kind, transcript] of [['input', content?.inputTranscription], ['output', content?.outputTranscription]]) {
              if (transcript?.text?.trim()) trace.turn.push({ target: this.target, kind, text: transcript.text, language: transcript.languageCode, at: performance.now() });
            }
          });
        }
        send(data) {
          if (typeof data === 'string' && new URL(this.url).pathname.endsWith('BidiGenerateContentConstrained')) {
            const frame = JSON.parse(data);
            if (frame.setup) this.target = frame.setup.generationConfig.translationConfig.targetLanguageCode;
            const pcm = frame.realtimeInput?.audio?.data;
            if (pcm && /[^A=]/.test(pcm)) trace.audio.push({ target: this.target, at: performance.now(), pcm });
          }
          return super.send(data);
        }
      };
    });
    step = 'verify non-fast and idle controls';
    await page.click('.translator-pair', { label: 'Open interpreter settings' });
    for (const value of ['voice', 'codex', 'fast']) {
      await page.selectOption(engine, { value });
      check(await page.evaluate((sel) => document.querySelector(sel)?.value, engine) === value, `engine did not switch to ${value}`);
      check(await speakersHidden(), `speaker buttons shown before a live ${value} call`);
    }
    await page.selectOption('.translator-languages label:first-child select', { value: 'ko' });
    await page.selectOption('.translator-languages label:last-child select', { value: 'ja' });
    const voice = 'loc=role:checkbox[name="통역 음성 듣기"]';
    if (!await page.evaluate(() => [...document.querySelectorAll('label.translator-toggle')].find((label) => label.textContent.includes('통역 음성 듣기'))?.querySelector('input')?.checked)) {
      await page.click(voice, { label: 'Enable translated audio' });
    }
    const pair = await page.evaluate(() => document.querySelector('.translator-pair-text')?.innerText);
    check(pair === '한국어 ⇄ 日本語', 'actual pair is not Korean–Japanese');
    step = 'press Start and observe connecting';
    await page.click(call, { label: 'Start fast interpretation' });
    await page.waitForSelector('.translator-status[data-phase="connecting"]', { timeout: 4000 });
    check(await speakersHidden(), 'speaker buttons shown while connecting');
    step = 'release fake mic and connect';
    await page.evaluate(() => window.__geminiFastSmoke.releaseMic());
    await page.waitForFunction(() => ['listening', 'error'].includes(document.querySelector('.translator-status')?.dataset.phase), undefined, { timeout: 12000 });
    check(await page.evaluate(() => document.querySelector('.translator-status')?.dataset.phase) === 'listening', 'Gemini did not go live');
    check(await speakersHidden(), 'speaker buttons shown during fast interpretation');
    check(await page.evaluate(() => performance.now() - window.__geminiFastSmoke.micAt) < leadMs - 450, 'Gemini connected too late for the file-mic preroll');
    step = 'listen to Korean and Japanese without switching anything';
    await page.waitForFunction(() => window.__geminiFastSmoke.audio.length > 0, undefined, { timeout: 14000 });
    step = 'wait for real translated transcript and playback';
    await page.waitForFunction(`(() => {
      const trace = window.__geminiFastSmoke;
      const text = (side) => [...document.querySelectorAll('.translator-entry[data-side="' + side + '"] .translator-translation')]
        .map((x) => x.textContent).join('');
      return (${matchesClips})(text('me'), text('them')) &&
        ['ja', 'ko'].every((l) => trace.playback.some((x) => x.target === l) && trace.feedback.some((x) => x.target === l));
    })()`, undefined, { timeout: 16000 });
    await page.waitForFunction(() => {
      const trace = window.__geminiFastSmoke;
      const latest = Math.max(...trace.feedback.map((x) => x.at), ...trace.turn.map((x) => x.at));
      return performance.now() - latest > 3500;
    }, undefined, { timeout: 8500 });
    step = 'verify routing on both live sockets';
    result = await page.evaluate(({ durations, gapMs }) => {
      const trace = window.__geminiFastSmoke;
      const first = trace.audio[0].at;
      const expected = [first, first + durations[0] + gapMs];
      const inUtterance = ({ at }, i) => at >= expected[i] - 300 && at <= expected[i] + durations[i] + 300;
      const framesByClip = expected.map((_, i) => trace.audio.filter((packet) => inUtterance(packet, i)));
      const gap = (framesByClip[1][0]?.at ?? 0) - (framesByClip[0].at(-1)?.at ?? 0);
      const languageCodes = (packets) => [...new Set(packets.map((x) => x.language?.toLowerCase().split('-')[0]))];
      return {
        acks: trace.acks.sort(), observedPacketGapMs: Math.round(gap),
        residualFrames: trace.audio.filter((packet) => !expected.some((_, i) => inUtterance(packet, i))).length,
        bubbles: [...document.querySelectorAll('.translator-entry')].map((row) => ({
          side: row.dataset.side, original: row.querySelector('.translator-original')?.textContent,
          translation: row.querySelector('.translator-translation')?.textContent, busy: row.getAttribute('aria-busy'),
        })),
        directions: ['ja', 'ko'].map((target, i) => {
          const frames = framesByClip[i];
          const wire = (kind) => trace.turn.filter((x) => x.target === target && x.kind === kind);
          const belongsToClip = (x) => x.at >= frames[0]?.at &&
            (i === 1 || x.at < framesByClip[1][0]?.at);
          const output = wire('output').filter(belongsToClip);
          const audio = trace.playback.find((x) => x.target === target && belongsToClip(x));
          const received = trace.received.find((x) => x.target === target && belongsToClip(x));
          const stream = (language) => frames.filter((x) => x.target === language).map((x) => x.pcm);
          return { target, input: wire('input').map((x) => x.text).join(''), output: output.map((x) => x.text).join(''),
            inputLanguages: languageCodes(wire('input')), outputLanguages: languageCodes(output),
            rejectedProviderOutput: wire('output').filter((x) => !belongsToClip(x)).map((x) => x.text).join(''),
            unexpectedPlayback: trace.playback.filter((x) => x.target === target && !belongsToClip(x)).length,
            frames: frames.length / 2, fanoutMatches: JSON.stringify(stream('ja')) === JSON.stringify(stream('ko')),
            feedbackSamples: trace.feedback.filter((x) => x.target === target).length,
            firstTextMs: output.length ? Math.round(output[0].at - frames[0].at) : null,
            firstAudioPacketMs: received ? Math.round(received.at - frames[0].at) : null,
            packetToPlaybackMs: received && audio && audio.at >= received.at ? Math.round(audio.at - received.at) : null,
            firstPlaybackMs: audio && frames.length ? Math.round(audio.at - frames[0].at) : null };
        }),
      };
    }, { durations, gapMs });
    check(JSON.stringify(result.acks) === '["ja","ko"]', 'expected two real Gemini setup acknowledgements');
    check(Math.abs(result.observedPacketGapMs - gapMs) < 550, 'incorrect clip gap on wire');
    check(result.bubbles.map((row) => row.side).join() === 'me,them' && result.bubbles.every((row) => !row.busy),
      'incorrect bubble count, order or settlement');
    check(matchesClips(result.bubbles[0].translation, result.bubbles[1].translation), 'incorrect translation in separated bubbles');
    for (const direction of result.directions) {
      const source = direction.target === 'ko' ? 'ja' : 'ko';
      check(direction.frames >= 10 && direction.fanoutMatches, `incorrect ${source} mic fanout`);
      check(direction.feedbackSamples > 0, `missing ${source} mic feedback`);
      check(direction.unexpectedPlayback === 0, `incorrect ${source} same-language playback`);
      // Input ASR may tag stray noise (e.g. "You" as en); require the source language, and target-only output.
      check(direction.inputLanguages.includes(source) && direction.outputLanguages.join() === direction.target, `incorrect ${source} provider transcript languages`);
      check(direction.firstPlaybackMs !== null && direction.firstPlaybackMs >= 0, `missing ${direction.target} playback`);
    }
    check(matchesClips(result.directions[0].output, result.directions[1].output), 'incorrect meaning in Gemini output');
    check(await speakersHidden(), 'speaker buttons shown after both utterances');
    step = 'stop, check released mic and hidden controls';
    await page.click(call, { label: 'Stop fast interpretation' });
    await page.waitForFunction(() => window.__geminiFastSmoke.tracks.length === 1 && window.__geminiFastSmoke.tracks.every((track) => track.readyState === 'ended'), undefined, { timeout: 3000 });
    check(await speakersHidden(), 'speaker buttons shown after Stop');
    step = 'verify live voice and Codex hide speaker buttons (local protocol fixtures)';
    await page.evaluate(() => {
      window.fetch = (url, ...args) => {
        if (url === '/api/live/interpret') return Promise.resolve(Response.json({ callId: 'smoke', sdp: 'answer' }));
        if (url === '/api/live/transcribe-secret') return Promise.resolve(Response.json({ secret: 'local-fixture' }));
        if (String(url).startsWith('/api/live/call/')) return Promise.resolve(new Response());
        return fetchReal(url, ...args);
      };
      const fetchReal = window.fetchRealForGeminiSmoke;
      window.RTCPeerConnection = class {
        iceGatheringState = 'complete';
        addTransceiver() { return { sender: { async replaceTrack() {} } }; }
        async createOffer() { return { sdp: 'offer' }; }
        async setLocalDescription(value) { this.localDescription = value; }
        async setRemoteDescription() {}
        close() {}
      };
      window.EventSource = class { close() {} };
      window.Worker = class { postMessage() {} terminate() {} };
      window.WebSocket = class {
        static OPEN = 1;
        readyState = 1;
        constructor() { setTimeout(() => this.onmessage?.({ data: '{"type":"session.created"}' }), 0); }
        send() {}
        close() {}
      };
    });
    for (const value of ['voice', 'codex']) {
      step = `open ${value} settings`;
      await page.click('.translator-pair', { label: 'Open interpreter settings' });
      await page.selectOption(engine, { value });
      check(await page.evaluate((sel) => document.querySelector(sel)?.value, engine) === value, `engine did not switch to ${value}`);
      step = `wait for ${value} live (local protocol)`;
      await page.click(call, { label: `Start ${value} with local protocol fixture` });
      await page.waitForSelector('.translator-status[data-phase="listening"]', { timeout: 5000 });
      check(await speakersHidden(), `speaker buttons shown during live ${value}`);
      step = `stop ${value} (local protocol)`;
      await page.click(call, { label: `Stop ${value} interpreter` });
      await page.waitForFunction(() => document.querySelector('.translator-call-button')?.getAttribute('aria-pressed') === 'false',
      undefined, { timeout: 3500 });
    }
    console.log(marker + JSON.stringify({ ok: true, pair, hidden: ['voice live (local)', 'codex live (local)', 'fast idle', 'fast connecting', 'fast live', 'stopped'], gapMs, ...result, micReleased: true }));
  } catch (error) {
    // Never publish arbitrary tool or provider errors (they can contain a socket URL).
    const safe = error?.message;
    const known = typeof safe === 'string' && /^(engine did not switch|speaker buttons shown|actual pair|Gemini did not go live|Gemini connected too late|expected two real|incorrect |missing ).*$/.test(safe);
    const diagnostic = await page.evaluate(() => {
      const t = window.__geminiFastSmoke;
      const group = (items, getKey) => items?.reduce((counts, item) => {
        const key = getKey(item);
        counts[key] = (counts[key] ?? 0) + 1;
        return counts;
      }, {});
      return { phase: document.querySelector('.translator-status')?.dataset.phase, acks: t?.acks,
        frames: group(t?.audio, (item) => item.target),
        playback: group(t?.playback, (item) => item.target), feedback: group(t?.feedback, (item) => item.target),
        texts: t?.turn.map(({ kind, target, text }) => `${target}/${kind}:${text}`).join(' ').slice(0, 400),
      };
    }).catch(() => undefined);
    console.log(marker + JSON.stringify({ ok: false, step, error: known ? safe : undefined, diagnostic, result }));
  }
}

async function trustedPath(path, kind, allowPrivateGroup = false) {
  assert(isAbsolute(path), 'tool path must be absolute');
  const actual = await realpath(path);
  const uid = process.getuid();
  const gid = process.getgid();
  for (let part = actual; ; part = dirname(part)) {
    const info = await stat(part);
    const owned = info.uid === uid || info.uid === 0;
    const type = part !== actual || kind === 'directory' ? info.isDirectory() : info.isFile() && (info.mode & 0o111);
    assert(owned && type && !(info.mode & 0o002), `untrusted tool path: ${part}`);
    if (info.mode & 0o020) {
      assert(allowPrivateGroup && info.uid === uid && info.gid === gid, `untrusted group-writable tool path: ${part}`);
      const acl = execFileSync('/usr/bin/getfacl', ['-cp', '--', part], { env: systemEnv, encoding: 'utf8', timeout: 3000 });
      assert(!/^(?:user|group):[^:]+:/m.test(acl), `named ACL on tool path: ${part}`);
    }
    if (part === '/') return actual;
  }
}

export function isNativeUidMap(text) {
  // The initial Linux user namespace maps all usable UIDs 1:1, including UID 0.
  return text.trim().split(/\s+/).join(' ') === '0 0 4294967295';
}

async function trustedTools() {
  assert(isNativeUidMap(await readFile('/proc/self/uid_map', 'utf8')) && (await stat('/')).uid === 0,
    'tool ownership requires the native Linux user namespace');
  // Bootstrap only fixed, non-group-writable system paths, even for the trust probes.
  const [getent, , ffmpeg, node, chromium, noLauncher] = await Promise.all(
    ['getent', 'getfacl', 'ffmpeg', 'node', '/usr/lib/chromium/chromium', 'false']
      .map((name) => trustedPath(name.startsWith('/') ? name : `/usr/bin/${name}`, 'executable')),
  );
  const lookup = (...args) => execFileSync(getent, args, { env: systemEnv, encoding: 'utf8', timeout: 3000 }).trim().split('\n').map((line) => line.split(':'));
  const uid = String(process.getuid());
  const gid = String(process.getgid());
  const [user] = lookup('passwd', uid);
  const [group] = lookup('group', gid);
  const privateGroup = user[2] === uid && user[3] === gid && group[2] === gid &&
    group[3].split(',').every((member) => !member || member === user[0]) &&
    lookup('passwd').every((entry) => entry[3] !== gid || entry[2] === uid);
  const [bun, appImage] = await Promise.all([
    trustedPath(process.execPath, 'executable', privateGroup),
    trustedPath(join(homedir(), 'Applications/ego-lite/ego-lite.AppImage'), 'executable', privateGroup),
  ]);
  return { bun, appImage, ffmpeg, node, chromium, noLauncher };
}

function procStat(pid) {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = text.slice(text.lastIndexOf(')') + 2).split(' ');
    return { state: fields[0], group: Number(fields[2]), session: Number(fields[3]), start: fields[19] };
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error;
  }
}

function runChild(command, args, options) {
  const child = spawn(command, args, { ...options, detached: true });
  const pid = child.pid;
  let start, identityError;
  try { start = pid && procStat(pid)?.start; } catch (error) { identityError = error; }
  let finished = false;
  const exited = new Promise((resolve) => {
    const done = (code) => { finished = true; resolve(code); };
    child.once('exit', done);
    child.once('error', () => done(null));
  });
  const alive = () => !!pid && !finished;
  const groupAlive = async () => {
    if (!pid) return false;
    if (alive()) return true;
    try { process.kill(-pid, 0); } catch (error) {
      if (error.code === 'ESRCH') return false;
      throw error;
    }
    if (identityError) throw identityError;
    const leader = procStat(pid);
    if (leader && leader.start !== start) return false;
    // Linux can retain orphaned zombies after termination; they no longer own files or ports.
    for (const name of await readdir('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      const proc = procStat(name);
      if (proc?.session === pid && proc.group === pid && proc.state !== 'Z') return true;
    }
    return false;
  };
  const signalGroup = (sig) => {
    try { process.kill(-pid, sig); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  };
  return { child, alive, exited, async stop() {
    for (const sig of ['SIGTERM', 'SIGKILL']) {
      if (!await groupAlive()) return true;
      signalGroup(sig);
      const deadline = Date.now() + 1200;
      while (Date.now() < deadline && await groupAlive()) await delay(50);
    }
    return !await groupAlive();
  } };
}

function bounded(promise, signal, ms) {
  const timeout = new AbortController();
  const limit = AbortSignal.any([signal, timeout.signal]);
  return Promise.race([promise, delay(ms, undefined, { signal: limit }).then(() => assert.fail('operation timed out'))])
    .finally(() => timeout.abort());
}

// Own one private temporary tree and every launched process group. A different invocation
// gets a different tree and kernel-assigned ports, so no global lock or stale-lock recovery.
export async function withSmokeRun(action) {
  const interruption = new AbortController();
  const { signal } = interruption;
  const children = [];
  let failureCode = 1;
  let dir;
  let liveGroup = false;
  let report;
  const abort = (reason, code = 1) => {
    if (signal.aborted) return;
    failureCode = code;
    interruption.abort(reason);
  };
  const handlers = {
    SIGINT: () => abort('interrupted by SIGINT', 130),
    SIGTERM: () => abort('interrupted by SIGTERM', 143),
    SIGHUP: () => abort('interrupted by SIGHUP', 129),
    uncaughtException: () => abort('uncaught smoke error'),
    unhandledRejection: () => abort('unhandled smoke rejection'),
  };
  for (const [event, handler] of Object.entries(handlers)) process.on(event, handler);
  try {
    dir = await mkdtemp(join(tmpdir(), 'cuelo-gemini-fast-'));
    signal.throwIfAborted();
    report = await action({ dir, signal, track(...args) {
      signal.throwIfAborted();
      const child = runChild(...args);
      children.push(child);
      return child;
    } });
  } catch (error) {
    report = { ok: false, error: error?.code === 'ERR_ASSERTION' ? error.message : undefined };
  } finally {
    const warnings = [];
    const stopped = await Promise.allSettled(children.map((child) => child.stop()));
    for (const [index, result] of stopped.entries()) {
      if (result.status === 'rejected') warnings.push(`process group ${children[index].child.pid}: ${result.reason?.code ?? 'cleanup not verified'}`);
      else if (!result.value) {
        liveGroup = true;
        warnings.push(`process group ${children[index].child.pid}: still live after termination`);
      }
    }
    if (dir) {
      try { await rm(dir, { recursive: true, force: true }); } catch (error) {
        warnings.push(`temporary directory ${dir}: ${error.code ?? 'cleanup failed'}`);
      }
    }
    for (const [event, handler] of Object.entries(handlers)) process.off(event, handler);
    if (signal.aborted) report = { ok: false, error: signal.reason };
    if (warnings.length) report = { ...report, cleanupWarnings: warnings };
  }
  return { report, exitCode: report.ok && !liveGroup ? 0 : failureCode };
}

async function makeProject(dir, nonce) {
  const project = join(dir, 'project');
  const app = join(project, 'app');
  const token = 'app/api/live/gemini-translate-token';
  await mkdir(join(project, token), { recursive: true });
  // Inputs stay in the real checkout; Next's generated types, config edits and cache stay here.
  for (const name of ['components', 'hooks', 'lib', 'node_modules', 'public', 'app/styles']) {
    await symlink(join(root, name), join(project, name));
  }
  for (const name of ['package.json', 'tsconfig.json', 'next.config.ts', 'postcss.config.mjs', 'app/layout.tsx',
    'app/globals.css', `${token}/route.ts`, `${token}/handler.ts`]) {
    await copyFile(join(root, name), join(project, name));
  }
  await writeFile(join(app, 'page.tsx'), `import { TranslatorView } from '@/components/translator/TranslatorView';
import { I18nProvider } from '@/hooks/useI18n';
export default function SmokePage() {
  return <I18nProvider><main data-smoke-run="${nonce}" className="workspace-shell" style={{ width: '100dvw', height: '100dvh' }}><TranslatorView /></main></I18nProvider>;
}
`);
  return project;
}

function collectOutput(child) {
  let output = '';
  child.stdout.setEncoding('utf8').on('data', (text) => { output = (output + text).slice(-32_000); });
  const closed = new Promise((resolve) => child.stdout.once('close', resolve));
  return { read: () => output, closed };
}

async function smoke({ dir, signal, track }) {
  let step = 'verify installed tools';
  try {
    const tools = await trustedTools();
    step = 'prepare disposable project';
    const key = join(homedir(), '.config/cuelo/gemini-live-translate.key');
    assert(await access(key).then(() => true, () => false), 'configured Gemini key file is unavailable');
    const home = join(dir, 'home');
    const clientHome = join(dir, 'client-home');
    const profile = join(dir, 'browser');
    const scratch = join(dir, 'tmp');
    await Promise.all([mkdir(scratch), mkdir(clientHome), mkdir(join(home, '.config/cuelo'), { recursive: true })]);
    await symlink(key, join(home, '.config/cuelo/gemini-live-translate.key'));
    const nonce = crypto.randomUUID();
    const project = await makeProject(dir, nonce);
    const env = { ...systemEnv, HOME: clientHome, TMPDIR: scratch, BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' };
    step = 'generate synthetic file mic';
    const { file, durations } = await makeMicFile(dir, env, tools.ffmpeg, signal, track);
    step = 'extract installed ego CLI';
    const extractor = track(tools.appImage, ['--appimage-extract', 'resources/ego-lite/*'], { cwd: dir, stdio: 'ignore', env });
    assert(await bounded(extractor.exited, signal, 8000) === 0, 'installed ego CLI extraction failed');
    const cli = join(dir, 'squashfs-root/resources/ego-lite/linux/ego-browser.mjs');
    step = 'start isolated dev:verify';
    const server = track(tools.bun, ['--bun', join(root, 'node_modules/next/dist/bin/next'), 'dev', '--webpack', '-H', '127.0.0.1', '-p', '0'], {
      cwd: project, stdio: ['ignore', 'pipe', 'ignore'], env: { ...env, HOME: home, CUELO_DIST_DIR: '.next-verify-scratch', NODE_ENV: 'development',
        PI_CODING_AGENT_DIR: join(dir, 'agent'), CUELO_AUTH_FILE: join(dir, 'web-auth.json'),
        NEXT_TELEMETRY_DISABLED: '1', NEXT_TELEMETRY_DEBUG: '1' },
    });
    const serverText = collectOutput(server.child);
    const startDeadline = Date.now() + 25000;
    let port;
    while (!port && server.alive() && Date.now() < startDeadline) {
      port = /Local:\s+http:\/\/127\.0\.0\.1:(\d+)/.exec(serverText.read())?.[1];
      if (!port) await delay(100, undefined, { signal });
    }
    assert(port && Number(port) > 0 && server.alive(), 'owned Next server did not announce its loopback port');
    const url = `http://127.0.0.1:${port}/`;
    step = 'render owned fixture';
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(35000)]) });
    assert(response.ok && (await response.text()).includes(`data-smoke-run="${nonce}"`), `owned Next fixture did not render (${response.status})`);
    step = 'start owned Chromium';
    const browser = track(tools.chromium, [
      '--headless=new', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
      `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-dev-shm-usage',
      '--disable-background-networking', '--lang=ko', '--accept-lang=ko',
      '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-audio-capture=${file}%noloop`,
      ...(process.env.GEMINI_SMOKE_NO_SANDBOX === '1' ? ['--no-sandbox'] : []),
    ], { env, stdio: 'ignore' });
    const browserDeadline = Date.now() + 8000;
    while (browser.alive() && Date.now() < browserDeadline &&
      !await access(join(profile, 'DevToolsActivePort')).then(() => true, () => false)) {
      await delay(50, undefined, { signal });
    }
    assert(browser.alive() && Date.now() < browserDeadline, 'owned Chromium did not start DevTools');
    step = 'run isolated ego Chromium TaskSpace';
    const source = `
      const task = await taskSpace('Gemini fast interpreter smoke');
      try {
        await (${scenario})(task, ${JSON.stringify(url)}, ${JSON.stringify(nonce)}, ${JSON.stringify(durations)}, ${leadMs}, ${gapMs}, ${JSON.stringify(marker)}, ${matchesClips});
      } finally {
        try { await task.finish({keep:[]}); }
        catch (error) {
          // Linux ego can lose the task tab during unregister. The owned process is still reaped.
          if (!error.message?.includes('are not registered to this Space')) throw error;
        }
      }`;
    const driver = track(tools.node, [cli, 'nodejs', '-e', source], {
      cwd: dir, stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...env, EGO_LITE_HEADLESS: '1', EGO_LITE_PROFILE_DIR: profile,
        EGO_LITE_STATE_PATH: join(dir, 'ego-state.json'), EGO_BROWSER_EXECUTABLE: tools.noLauncher },
    });
    const driverText = collectOutput(driver.child);
    const [code] = await bounded(Promise.all([driver.exited, driverText.closed]), signal, 65000);
    const summary = driverText.read().split('\n').find((line) => line.startsWith(marker));
    assert(code === 0 && summary && server.alive() && browser.alive(), `owned browser driver did not complete (exit ${code})`);
    return JSON.parse(summary.slice(marker.length));
  } catch (error) {
    return { ok: false, step, error: error?.code === 'ERR_ASSERTION' ? error.message : undefined };
  }
}

if (import.meta.main) {
  const { report, exitCode } = await withSmokeRun(smoke);
  console.log(JSON.stringify(report));
  process.exitCode = exitCode;
}
