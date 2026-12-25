import { fork, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const agentDir = process.env.PI_CODING_AGENT_DIR || process.env.OMP_AGENT_DIR;
const dir = process.env.OMP_DELEGATION_MODEL_DIR
  || join(agentDir ? dirname(agentDir) : join(homedir(), '.omp'), 'cache/delegation-router/minilm-2c4055b');
const guidance = {
  solo: 'This looks like one small task: do it directly.',
  owner: 'This looks like one large coupled task. If its investigation or output would crowd your context, hand the full scope to one Maker with ordered steps and keep acceptance; do it yourself when it is small.',
  parallel: 'This looks like several independent tracks. Settle shared contracts first, then dispatch one Maker per ready track in a single tasks[] batch with separate OWNED_PATHS, and work on your own part meanwhile. Stay solo only if the tracks prove coupled or small.',
};
type Route = keyof typeof guidance;

// Quoted text and code are material, not instructions.
const material = /```[\s\S]*?(?:```|$)|`[^`\n]*`|"[^"\n]{1,300}"|“[^”\n]{1,300}”|「[^」\n]{1,300}」/gu;
// A general principle ("use more agents when it helps") neither assigns the work nor shows independent tracks.
const conditional = /(?:유리|필요|유용|적절|도움|이득|가능)[^\s,.]*(?:면|\s?때)|\b(?:if|when|where)\b[^,.]*\b(?:helps?|helpful|needed|necessary|useful|possible|appropriate)\b/iu;
const imperative = String.raw`(?:해(?:줘|라|주세요|주십시오)?(?![가-힣])|해서(?![가-힣])|하(?:세요|십시오|자|고)(?![가-힣])|할\s*것)`;
const act = String.raw`(?:(?:작업|처리|진행|수정|구현|개발|조사|마무리|실행)(?:을|를)?\s*)?${imperative}`;
const agent = String.raw`(?:메이커|(?:서브|하위)\s*에이전트|에이전트)`;
const employ = String.raw`(?:써(?:줘|라|서)?(?![가-힣])|(?:띄워|돌려|맡겨|시켜|나눠)|(?:사용|활용|투입|호출|위임|발주)\s*${imperative})`;
// An explicit division of work (including a prohibition) belongs to the user, not the classifier.
const forbidden = new RegExp([
  String.raw`${agent}(?:들)?(?:을|를|은|는|한테|에게)?\s*(?:더\s*)?(?:없이|말고|금지|(?:쓰|띄우|돌리|만들|부르|맡기|시키|나누)지\s*(?:마|말|않)|(?:사용|활용|투입|호출|위임|발주)(?:은|을)?\s*(?:하지\s*(?:마|말|않)|금지|없이))`,
  String.raw`(?:위임|병렬(?:로|\s*(?:처리|진행|작업|실행))?)(?:은|을|를)?\s*(?:하지\s*(?:마|말|않)|금지|없이|말고)`,
  String.raw`(?:혼자서?|단독으로|solo로)\s*(?:다|전부|모두|끝까지|직접|계속)?\s*(?:${act}|끝내|고쳐\s*(?:줘|라)|맡아)`,
  String.raw`\b(?:do not|don't|never|without|no|avoid)\s+(?:\w+\s+){0,3}(?:makers?|sub[- ]?agents?|delegat\w+|parallel\w*)\b`,
  String.raw`\b(?:do not|don't|never)\s+(?:use|using|spawn|launch|dispatch|run|start|call|involve|assign)\s+(?:\w+\s+){0,2}agents?\b|\b(?:without|no|avoid)\s+(?:(?:using|any|other|extra|more|additional)\s+){0,2}agents?(?=\s*(?:[.,!;:)]|$|(?:and|or|for|on|please)\b))`,
  String.raw`\b(?:do|handle|finish|work|complete|implement|fix|stay|go)\b[^.\n]{0,40}\b(?:alone|solo|by yourself|on your own)\b(?=\s*(?:[.,!;)]|$|and\b|please\b))`,
].join('|'), 'iu');
const assigned = new RegExp([
  // A count alone may only describe ("an agent count of 3 is shown"), so it needs a verb that hands work over.
  String.raw`(?:${agent}\s*[1-9]\d*\s*(?:명|개)|[1-9]\d*\s*(?:명|개)의?\s*${agent})(?:씩|만)?(?:을|를|한테|에게|으로|로|이|가)?\s*(?:동시에\s*|병렬로\s*)?(?:${employ}|${act})`,
  String.raw`${agent}(?:들)?(?:을|를|한테|에게|로)?\s*${employ}`,
  String.raw`위임\s*${imperative}|병렬로\s*(?:나눠서?\s*)?${act}|병렬\s*(?:처리|진행|작업|실행|개발|구현)(?:을|를|으로)?\s*${imperative}`,
  String.raw`\b(?:use|spawn|dispatch|launch|assign|run)\s+(?:(?:\w+\s+){0,3}(?:makers?|sub[- ]?agents?)|(?:\d+|two|three|four|five|several|multiple)\s+(?:\w+\s+)?agents?)\b|\bdelegate\s+(?:this|it|these|each|the|to)\b`,
  String.raw`\b(?:do|run|work|handle|process|implement|build)\b[^.\n]{0,60}\bin parallel\b`,
].join('|'), 'iu');
// "Go on" says nothing about the size of the work it continues.
const continuation = /^(?:응|네|예|ㅇㅇ|ㄱㄱ?|그래|좋아|오케이|계속|이어서|진행|그렇게|ok(?:ay)?|yes|sure|go|continue|proceed)(?![a-z])[^\n]{0,24}$/iu;

const STRUCTURE_MIN = 200;
const heading = /^\s{0,3}#{1,6}\s+(.+)$/u;
const numbered = /^\s?(?:\*\*)?\d{1,2}[.)]\s*(?:\*\*)?\s*(\S.*)$/u;
const labelled = /^\s{0,3}(?:#{1,6}\s+|[-*]\s+)?(?:\*\*)?(?:(?:트랙|영역|모듈|워크스트림)\s*(?:[A-Z]|\d{1,2})|(?:track|workstream|module|area)\s+(?:[A-Z]|\d{1,2}))(?![\p{L}\d])/iu;
const goalSection = /목표|구현|작업|할\s*일|요구|요청|개선|goals?|tasks?|requirements?|implementation|to-?do/iu;
const sideSection = /배경|원인|재현|검증|제약|주의|참고|조건|순서|절차|단계|로그|릴리즈|릴리스|배포|background|cause|reproduc|verif|constraint|note|acceptance|procedure|steps|logs?|release|deploy/iu;
const processItem = /^(?:먼저|그\s*다음|마지막으로|이후)|(?:재현|원인|로그|테스트|시험|검증|확인|커밋|푸시|배포|보고)(?:을|를|만)?\s*(?:하|해|한|찾|파악|분석|실행|통과|돌|$)|^(?:first|then|next|finally|reproduce|find|check|verify|test|run|commit|push|deploy|report)\b/iu;
// A pasted error line reports a symptom of one request.
const errorLine = /^(?:[\w.]*(?:Error|Exception|Rejection|Warning)|E[A-Z]{3,})(?:\s*:|\s+(?:in|at)\s+\S+:\d+)/u;
const independent = /서로\s*(?:독립|무관)|(?:독립적인|독립된|별개의|무관한)\s*(?:[^\s.]+\s+){0,2}(?:작업|기능|모듈|트랙|영역|조각|과제|프로젝트)|의존\s*(?:관계|성)?[가이은는]?\s*없|\bindependent\s+(?:\w+\s+){0,2}(?:tracks?|features?|modules?|tasks?|areas?|workstreams?|projects?)\b|\bunrelated\s+(?:\w+\s+)?(?:tasks?|features?|modules?|areas?)\b/iu;
const serial = /순서대로|순차(?:적으로)?|차례대로|한\s*번에\s*하나씩|서로\s*(?:의존|얽힌)|\b(?:in order|one at a time|sequentially|step by step)\b/iu;
const readingOnly = /(?:요약|번역|설명|교정)\s*(?:해|좀|부탁)|\b(?:summari[sz]e|translate|explain|proofread)\b/iu;

const instructions = (text: string) => text.replace(material, ' ').split(/\n|(?<=[.!?])\s+/u);

function userDivided(text: string) {
  return instructions(text).some(line => forbidden.test(line) || (assigned.test(line) && !conditional.test(line)));
}

/** The classifier reads at most 126 tokens. A longer request is judged by the independent tracks it lists. */
function listsParallelTracks(text: string) {
  if (text.length < STRUCTURE_MIN) return false;
  const lines = text.replace(material, ' ').split('\n');
  if (readingOnly.test(lines.find(line => line.trim()) ?? '')) return false;
  let side = false, ordered = false, declared = false;
  const items: string[] = [];
  const labels = new Set<string>();
  for (const line of lines) {
    const title = heading.exec(line)?.[1];
    if (title) {
      side = sideSection.test(title) && !goalSection.test(title);
      ordered = false;
    }
    if (side) continue;
    if (independent.test(line) && !conditional.test(line)) declared = true;
    const label = labelled.exec(line)?.[0];
    if (label) { labels.add(label.replace(/[^\p{L}\d]/gu, '').toLowerCase()); continue; }
    const item = numbered.exec(title ?? line)?.[1];
    // A line that asks for an order makes the list under it steps, not tracks.
    if (!item) ordered ||= serial.test(line);
    else if (!ordered && !errorLine.test(item)) items.push(item);
  }
  // A list that both opens and closes on a process step ("reproduce ... run the tests") is one procedure.
  const procedure = items.length > 1 && processItem.test(items[0]!) && processItem.test(items.at(-1)!);
  return declared || labels.size >= 2 || (!procedure && items.filter(item => !processItem.test(item)).length >= 3);
}

let child: ChildProcess | undefined;
let ready = false, retryAt = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
let turnTimer: ReturnType<typeof setTimeout> | undefined;
let pending: ((route: Route | undefined) => void) | undefined;
let onReady: (() => void) | undefined;

function stop(failed = true) {
  clearTimeout(timer);
  clearTimeout(turnTimer);
  const proc = child;
  child = undefined;
  ready = false;
  onReady = undefined;
  if (failed) retryAt = performance.now() + 60000;
  pending?.(undefined);
  pending = undefined;
  proc?.kill('SIGKILL');
}

export function warmDelegationRouter() {
  if (child || performance.now() < retryAt || !existsSync(join(dir, 'model_quantized.onnx')) || !existsSync(join(dir, 'tokenizer.json'))) return;
  try {
    const proc = child = fork(join(import.meta.dir, 'delegation-model.ts'), [dir], {
      execPath: process.execPath, execArgv: ['--no-install'], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    proc.unref();
    timer = setTimeout(stop, 10000);
    timer.unref();
    const lost = () => { if (child === proc) stop(); };
    proc.once('error', lost).once('exit', lost).once('disconnect', lost);
    proc.on('message', value => {
      if (child !== proc) return;
      clearTimeout(timer);
      clearTimeout(turnTimer);
      if (!ready && value === 'ready') {
        ready = true;
        if (onReady) {
          const send = onReady;
          onReady = undefined;
          send();
          return;
        }
      } else if (pending && (value === 'solo' || value === 'owner' || value === 'parallel' || value === 'abstain')) {
        pending(value === 'abstain' ? undefined : value);
        pending = undefined;
      } else { stop(); return; }
      timer = setTimeout(() => stop(false), 300000);
      timer.unref();
    });
  } catch { stop(); }
}

export async function delegationHint(text: string) {
  if (userDivided(text) || continuation.test(text.trim())) return undefined;
  warmDelegationRouter();
  // A busy, timed-out, failed or ambiguous classification leaves the original Auto decision unless the request itself lists tracks.
  let route: Route | undefined;
  if (child && !pending && text.length <= 2048) {
    route = await new Promise<Route | undefined>(resolve => {
      pending = resolve;
      const send = () => {
        clearTimeout(turnTimer);
        timer = setTimeout(() => stop(true), 150);
        try { child!.send(text); } catch { stop(); }
      };
      if (ready) {
        clearTimeout(timer);
        send();
      } else {
        onReady = send;
        // A turn that arrives during warmup gives up without killing the worker, whose 10 s warmup may still finish.
        turnTimer = setTimeout(() => {
          if (pending !== resolve) return;
          pending = undefined;
          onReady = undefined;
          resolve(undefined);
        }, 1200);
      }
    });
  }
  if (!route && listsParallelTracks(text)) route = 'parallel';
  if (!route) return undefined;
  return {
    customType: 'cuelo-auto-route', display: false, attribution: 'agent' as const, details: { route },
    content: `This turn only, unless the user specified how to divide work: ${guidance[route]}`,
  };
}
