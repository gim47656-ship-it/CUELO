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
// A closing step, a boundary or a section title is numbered like a goal but is no work of its own.
const joint = String.raw`(?:\s*(?:및|와|과|·|,|/|&|\+)\s*|\s+)`;
const closing = String.raw`(?:검증|검토|교차\s*검토|재검수|테스트|게시|배포|커밋|푸시|통합|보고|기록|마무리|릴리[스즈]|패키징|결과|확인|갱신|반영|최종|표준|실제|실전|운영|Git)`;
const sectionName = String.raw`(?:사용자|목표|배경|범위|작업\s*(?:범위|요청)|요청|요구\s*사항|완료\s*기준|기준\s*문서|근거\s*파일|현재\s*상태|산출물|경계|goals?|(?:out of )?scope|background|context|acceptance(?: criteria)?|constraints?|requirements?|current state|results?)`;
const itemEnd = String.raw`\s*(?:\([^)]*\)\s*)?(?::|$)`;
const sideItem = new RegExp([
  `^${closing}(?:${joint}${closing})*${itemEnd}`,
  `^${sectionName}(?:${joint}${sectionName})*${itemEnd}`,
  // "Keep the login state" can be a feature; "keep compatibility" bounds the others.
  String.raw`^[^:]*(?:금지|보존|(?:기존|현재|지속|호환|동작|품질|정확도|구조|계약|강점)[^:]*유지)${itemEnd}`,
  String.raw`^(?:publish|preserve|keep|do not|don't|never)\b`,
  String.raw`^update\s+(?:\w+\s+){0,3}(?:records?|changelog|notes?|handoff)\b`,
].join('|'), 'iu');
const isSideItem = (item: string) => processItem.test(item) || sideItem.test(item.replace(/\*\*|^\[[^\]]*\]/gu, '').trim());
// A pasted error line reports a symptom of one request.
const errorLine = /^(?:[\w.]*(?:Error|Exception|Rejection|Warning)|E[A-Z]{3,})(?:\s*:|\s+(?:in|at)\s+\S+:\d+)/u;
const independent = /서로\s*(?:독립|무관)|(?:독립적인|독립된|별개의|무관한)\s*(?:[^\s.]+\s+){0,2}(?:작업|기능|모듈|트랙|영역|조각|과제|프로젝트)|(?:서로|상호|(?:작업|기능|모듈|트랙|영역|조각|항목)들?\s*(?:간|사이))(?:에는?|의)?\s*의존\s*(?:관계|성)?[가이은는]?\s*없|(?<!(?:외부|패키지|라이브러리|모듈|플러그인|에이전트)\s*)의존\s*(?:관계|성)?[가이은는]?\s*없는\s*(?:여러|두|세|\d+)\s*(?:개의?\s*)?(?:작업|기능|모듈|트랙|영역|항목)|\bindependent\s+(?:\w+\s+){0,2}(?:tracks?|features?|modules?|tasks?|areas?|workstreams?|projects?)\b|\bunrelated\s+(?:\w+\s+)?(?:tasks?|features?|modules?|areas?)\b/iu;
// A sentence that places the work in the past tells what happened, not what to do. "The two we discussed yesterday" does not.
const narrated = /(?:이었|였|지난|이전|앞서|예전|아까|어제|방금).*[었았였했됐갔왔졌겼났렸쳤봤](?:습니)?다[.!]?\s*$|^\s*(?:last time|previously|earlier|yesterday)\b|\b(?:was|were)\b.*\bindependent\b/iu;
const serial = /순서대로|순차(?:적으로)?|차례대로|한\s*번에\s*하나씩|서로\s*(?:의존|얽힌)|\b(?:in order|one at a time|sequentially|step by step)\b/iu;
const readingOnly = /(?:요약|번역|설명|교정)\s*(?:해|좀|부탁)|\b(?:summari[sz]e|translate|explain|proofread)\b/iu;
// The classifier also calls a one-line "optimize it and ship" parallel. Two tracks need a joining word, a list or a count.
const joined = /[,;·\n]|[가-힣](?:와|과|랑|하고|고|며)\s|그리고|및|각각|각자|따로|나눠|독립|별개|병렬|여러|두\s|세\s|\d\s*(?:개|가지|군데)|\b(?:and|both|each|separate(?:ly)?|independent|parallel|two|three|several)\b/iu;
const namesOneTask = (text: string) => !joined.test(text.trim().replace(/^(?:그리고|그럼|또|please)[,\s]+/iu, ''));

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
    if (line.split(/(?<=[.!?])\s+/u).some(part => independent.test(part) && !conditional.test(part) && !narrated.test(part))) declared = true;
    const label = labelled.exec(line)?.[0];
    if (label) { labels.add(label.replace(/[^\p{L}\d]/gu, '').toLowerCase()); continue; }
    const item = numbered.exec(title ?? line)?.[1];
    // A line that asks for an order makes the list under it steps, not tracks.
    if (!item) ordered ||= serial.test(line);
    else if (!ordered && !errorLine.test(item)) items.push(item);
  }
  // A list that both opens and closes on a process step ("reproduce ... run the tests") is one procedure.
  const procedure = items.length > 1 && processItem.test(items[0]!) && processItem.test(items.at(-1)!);
  return declared || labels.size >= 2 || (!procedure && items.filter(item => !isSideItem(item)).length >= 3);
}

interface Worker {
  child?: ChildProcess;
  ready: boolean;
  retryAt: number;
  timer?: ReturnType<typeof setTimeout>;
  turnTimer?: ReturnType<typeof setTimeout>;
  pending?: (route: Route | undefined) => void;
  onReady?: () => void;
  /** The classification now running on a ready worker. */
  turn?: Promise<unknown>;
}
// Each session may load its own copy of this module; they share one model process (about 260 MB). Bump the key when Worker changes.
const WORKER = Symbol.for('cuelo.delegationRouter.v1');
const shared = globalThis as { [WORKER]?: Worker };
const worker = shared[WORKER] ??= { ready: false, retryAt: 0 };

function stop(failed = true) {
  clearTimeout(worker.timer);
  clearTimeout(worker.turnTimer);
  const proc = worker.child;
  worker.child = undefined;
  worker.ready = false;
  worker.onReady = undefined;
  if (failed) worker.retryAt = performance.now() + 60000;
  worker.pending?.(undefined);
  worker.pending = undefined;
  proc?.kill('SIGKILL');
}

export function warmDelegationRouter() {
  if (worker.child || performance.now() < worker.retryAt || !existsSync(join(dir, 'model_quantized.onnx')) || !existsSync(join(dir, 'tokenizer.json'))) return;
  try {
    const proc = worker.child = fork(join(import.meta.dir, 'delegation-model.ts'), [dir], {
      execPath: process.execPath, execArgv: ['--no-install'], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    proc.unref();
    worker.timer = setTimeout(stop, 10000);
    worker.timer.unref();
    const lost = () => { if (worker.child === proc) stop(); };
    proc.once('error', lost).once('exit', lost).once('disconnect', lost);
    proc.on('message', value => {
      if (worker.child !== proc) return;
      clearTimeout(worker.timer);
      clearTimeout(worker.turnTimer);
      if (!worker.ready && value === 'ready') {
        worker.ready = true;
        if (worker.onReady) {
          const send = worker.onReady;
          worker.onReady = undefined;
          send();
          return;
        }
      } else if (worker.pending && (value === 'solo' || value === 'owner' || value === 'parallel' || value === 'abstain')) {
        worker.pending(value === 'abstain' ? undefined : value);
        worker.pending = undefined;
      } else { stop(); return; }
      worker.timer = setTimeout(() => stop(false), 300000);
      worker.timer.unref();
    });
  } catch { stop(); }
}

function classify(text: string) {
  return new Promise<Route | undefined>(resolve => {
    worker.pending = resolve;
    const send = () => {
      clearTimeout(worker.turnTimer);
      worker.timer = setTimeout(() => stop(true), 150);
      try { worker.child!.send(text); } catch { stop(); }
    };
    if (worker.ready) {
      clearTimeout(worker.timer);
      send();
    } else {
      worker.onReady = send;
      // A turn that arrives during warmup gives up without killing the worker, whose 10 s warmup may still finish.
      worker.turnTimer = setTimeout(() => {
        if (worker.pending !== resolve) return;
        worker.pending = undefined;
        worker.onReady = undefined;
        resolve(undefined);
      }, 1200);
    }
  });
}

export async function delegationHint(text: string) {
  if (userDivided(text) || continuation.test(text.trim())) return undefined;
  warmDelegationRouter();
  // A timed-out, failed or ambiguous classification leaves the original Auto decision unless the request itself lists tracks.
  let route: Route | undefined;
  if (text.length <= 2048) {
    // Wait for one other session's turn at most, 150 ms. During warmup, or behind a longer queue, go on without a route.
    if (worker.ready && worker.pending) await worker.turn;
    if (worker.child && !worker.pending) route = await (worker.turn = classify(text));
  }
  if (route === 'parallel' && namesOneTask(text)) route = undefined;
  if (!route && listsParallelTracks(text)) route = 'parallel';
  if (!route) return undefined;
  return {
    customType: 'cuelo-auto-route', display: false, attribution: 'agent' as const, details: { route },
    content: `This turn only, unless the user specified how to divide work: ${guidance[route]}`,
  };
}
