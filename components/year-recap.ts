/** 2026 연말 리캡. 데스크톱과 웹이 같은 파일을 쓰므로 프레임워크와 전역 CSS에 기대지 않는다. */

type Recap = {
  prompts: number;
  sessions: number;
  maxPrompts: number;
  agents: number;
  tokens: number;
  agentTokens: number;
  hours: number[];
  days: Record<string, number>;
  models: { name: string; months: number[] }[];
};

const YEAR = 2026;
const OPENS_AT = Date.parse("2026-12-01T00:00:00+09:00");
const CLOSES_AT = Date.parse("2027-01-01T00:00:00+09:00");
const KST_OFFSET = 9 * 3_600_000;
const DAY = 86_400_000;
/** 절전 중에는 타이머가 멈추므로 자정까지 한 번에 재지 않는다. */
const RECHECK = 60_000;
const NAMED_MODELS = 5;

const CSS = `
:host { all: initial; font-family: inherit; color-scheme: dark; }
*, *::before, *::after { box-sizing: border-box; }
[hidden] { display: none !important; }
h2, h3, p, ol, dl, dd { margin: 0; padding: 0; font: inherit; }
button { font: inherit; cursor: pointer; -webkit-app-region: no-drag; }
button:focus-visible { outline: 2px solid #fff; outline-offset: 2px; box-shadow: 0 0 0 5px #2f6bff; }

.entry { display: inline-flex; align-items: center; gap: 7px; height: 28px; padding: 0 11px 0 9px; border: 1px solid #ffffff38; border-radius: 8px; background: #0b0b0c; color: #fff; font-size: 12px; font-weight: 750; line-height: 1; letter-spacing: .01em; white-space: nowrap; }
.entry:hover { background: #2a2a2e; }
.mark { display: flex; align-items: flex-end; gap: 2px; height: 12px; }
.mark i { width: 3px; border-radius: 1px; }
.mark i:nth-child(1) { height: 6px; background: #4b86ff; }
.mark i:nth-child(2) { height: 12px; background: #ff7ac6; }
.mark i:nth-child(3) { height: 9px; background: #c8f43a; }

dialog { width: min(1060px, calc(100vw - 32px)); max-width: none; max-height: calc(100dvh - 32px); margin: auto; padding: 0; border: 1px solid #ffffff24; border-radius: 22px; background: #0b0b0c; color: #fff; overflow: auto; overscroll-behavior: contain; scrollbar-width: thin; scrollbar-color: #55555c transparent; font-size: 14px; line-height: 1.4; word-break: keep-all; -webkit-app-region: no-drag; }
dialog::backdrop { background: rgb(0 0 0 / .62); }
dialog[open] { animation: rise .24s cubic-bezier(.2, .8, .2, 1); }
@keyframes rise { from { opacity: 0; transform: translateY(14px); } }
.poster { padding: 20px; }
header { display: flex; align-items: center; gap: 16px; padding: 0 2px 16px 6px; }
h2 { display: flex; flex-wrap: wrap; gap: 0 12px; font-size: 26px; font-weight: 850; line-height: 1.1; letter-spacing: -.025em; }
h2 span + span { color: #a6a6ae; }
.thanks { margin-left: auto; font-size: 15px; font-weight: 600; }
.sources { display: flex; flex-wrap: wrap; gap: 4px 16px; padding: 12px 4px 0; color: #c9c9d0; font-size: 12px; overflow-wrap: anywhere; }
.missing { color: #ffb68f; }
.close { display: grid; place-items: center; flex: none; width: 36px; height: 36px; padding: 0; border: 0; border-radius: 10px; background: #26262a; color: #fff; }
.close:hover { background: #3a3a40; }

.grid { display: grid; grid-template-columns: minmax(0, 1.12fr) minmax(0, 1fr); gap: 8px; }
.cards { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.models, .card { container-type: inline-size; border-radius: 14px; }
.models { display: flex; flex-direction: column; min-height: 540px; padding: 22px; background: #1d1d20; }
h3 { font-size: 14px; font-weight: 650; }
.top { margin: 14px 0 0; padding-bottom: .2em; color: #4b86ff; font-size: clamp(32px, calc(158cqi / var(--chars)), 96px); font-weight: 850; line-height: .98; letter-spacing: -.045em; overflow-wrap: anywhere; }
.top span { display: block; }
.note { color: #b4b4bc; }
.usage { display: flex; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-top: 16px; padding-top: 12px; border-top: 1px solid #ffffff26; font-size: 13px; color: #c7c7ce; }
.usage b { display: block; color: #fff; font-size: clamp(20px, 5.6cqi, 32px); letter-spacing: -.035em; }
.usage small { font-size: 12px; }
.chart { display: grid; grid-template-columns: repeat(12, minmax(0, 1fr)); gap: 6px; flex: 1; min-height: 130px; margin-top: 18px; }
.month { display: flex; flex-direction: column; gap: 7px; min-width: 0; }
.track { display: flex; flex-direction: column; justify-content: flex-end; flex: 1; border-bottom: 1px solid #4a4a51; }
.stack { display: flex; flex-direction: column-reverse; gap: 1px; border-radius: 4px 4px 0 0; overflow: hidden; }
.stack i { min-height: 1px; flex-basis: 0; }
.month b { color: #b4b4bc; font-size: 12px; font-weight: 550; text-align: center; }
.legend { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 7px 18px; margin-top: 18px; list-style: none; font-size: 13px; }
.legend li { display: flex; align-items: center; gap: 8px; min-width: 0; }
.legend i { flex: none; width: 10px; height: 10px; border-radius: 3px; }
.legend span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.legend b { margin-left: auto; color: #b4b4bc; font-weight: 550; font-variant-numeric: tabular-nums; }

.card { display: flex; flex-direction: column; justify-content: space-between; gap: 14px; min-height: 124px; padding: 15px 16px; color: #101011; }
.wide { grid-column: 1 / -1; }
.value { font-size: min(54px, calc((100cqi - 24px) / (var(--chars) * .56))); font-weight: 850; line-height: 1; letter-spacing: -.045em; white-space: nowrap; font-variant-numeric: tabular-nums; }
.value small { margin-left: 4px; font-size: 17px; font-weight: 700; letter-spacing: 0; }
.blue { background: #2f6bff; color: #fff; }
.pink { background: #ff7ac6; }
.lime { background: #c8f43a; }
.red { background: #ff5346; }
.mint { background: #6fe7c0; }
.cream { background: #f6ecd6; }
.lime .value { font-size: 50px; }
.busy { display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: end; gap: 22px; }
.spark { display: flex; align-items: flex-end; gap: 2px; height: 58px; }
.spark i { flex: 1; min-height: 2px; border-radius: 2px 2px 0 0; background: #10101152; }
.spark i.peak { background: #101011; }
.ticks { display: flex; justify-content: space-between; margin-top: 5px; font-size: 12px; }
.heat { display: grid; grid-template-rows: repeat(7, 1fr); grid-template-columns: repeat(53, minmax(0, 1fr)); grid-auto-flow: column; gap: 2px; }
.heat i { aspect-ratio: 1; border-radius: 2px; background: #e2d6ba; }
.heat i[data-level="1"] { background: #ffb59c; }
.heat i[data-level="2"] { background: #ff7a5c; }
.heat i[data-level="3"] { background: #d93a2b; }
.heat i[data-level="4"] { background: #7a1410; }
.heat i.later { background: none; box-shadow: inset 0 0 0 1px #e2d6ba; }
.cream .title { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 2px 12px; }

.state { display: grid; place-content: center; justify-items: center; gap: 14px; min-height: min(540px, 60dvh); padding: 32px; border-radius: 14px; background: #1d1d20; text-align: center; }
.state strong { font-size: 22px; font-weight: 750; }
.state button { height: 38px; padding: 0 18px; border: 0; border-radius: 10px; background: #fff; color: #101011; font-weight: 700; }
.state button:hover { background: #dcdce2; }
.wait { display: flex; align-items: flex-end; gap: 5px; height: 36px; }
.wait i { width: 9px; height: 100%; border-radius: 2px; background: #4b86ff; transform-origin: bottom; animation: beat .9s ease-in-out infinite alternate; }
.wait i:nth-child(2) { background: #ff7ac6; animation-delay: -.3s; }
.wait i:nth-child(3) { background: #c8f43a; animation-delay: -.6s; }
@keyframes beat { from { transform: scaleY(.3); } }

@media (max-width: 860px) {
  .grid { grid-template-columns: minmax(0, 1fr); }
  .models { min-height: 460px; }
}
@media (max-width: 560px) {
  dialog { width: calc(100vw - 16px); max-height: calc(100dvh - 16px); border-radius: 18px; }
  .poster { padding: 12px; }
  header { flex-wrap: wrap; gap: 6px 12px; padding: 2px 2px 12px 4px; }
  h2 { font-size: 22px; }
  .close { width: 44px; height: 44px; margin-left: auto; }
  .thanks { order: 1; width: 100%; margin: 0; }
  .models { padding: 16px; }
  .chart { gap: 4px; }
  .legend { grid-template-columns: minmax(0, 1fr); }
  .busy { grid-template-columns: minmax(0, 1fr); gap: 12px; }
  .heat { gap: 1px; }
  .heat i { border-radius: 1px; }
}
@media (prefers-reduced-motion: reduce) {
  dialog[open], .wait i { animation: none; }
}
`;

const COLORS = ["#4b86ff", "#ff7ac6", "#c8f43a", "#ff5346", "#6fe7c0"];
const REST_COLOR = "#77777f";

const format = (value: number) => value.toLocaleString("ko-KR");
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
const kstDate = (time: number) => new Date(time + KST_OFFSET).toISOString().slice(0, 10);
const dateLabel = (date: string) => `${Number(date.slice(5, 7))}월 ${Number(date.slice(8, 10))}일`;
const hourLabel = (hour: number) => `${hour < 12 ? "오전" : "오후"} ${hour % 12 || 12}시`;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", ...children: (Node | string)[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children);
  return node;
}

function image<T extends HTMLElement>(node: T, label: string): T {
  node.setAttribute("role", "img");
  node.setAttribute("aria-label", label);
  return node;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const isCounts = (value: unknown, length: number): value is number[] => Array.isArray(value) && value.length === length && value.every(isCount);

function parse(value: unknown): Recap {
  if (isObject(value)) {
    const { prompts, sessions, maxPrompts, agents, tokens, agentTokens, hours, days, models } = value;
    if (isCount(prompts) && isCount(sessions) && isCount(maxPrompts) && isCounts(hours, 24)
      && isCount(agents) && isCount(tokens) && isCount(agentTokens) && agentTokens <= tokens
      && isObject(days) && Object.values(days).every(isCount)
      && Array.isArray(models) && models.every((model: unknown) => isObject(model) && typeof model.name === "string" && isCounts(model.months, 12)))
      return { prompts, sessions, maxPrompts, agents, tokens, agentTokens, hours, days: days as Recap["days"], models: models as Recap["models"] };
  }
  throw new Error("리캡 응답 형식이 올바르지 않습니다.");
}

type Source = { name: string; hostname?: string; load: () => Promise<unknown> };

function snapshot(value: unknown) {
  if (!isObject(value) || typeof value.source !== "string" || !value.source || !isCount(value.at) || value.at >= CLOSES_AT) {
    throw new Error("호스트 정보가 없습니다.");
  }
  return { ...parse(value), source: value.source, at: value.at };
}

/** A host may be reachable directly and also represented by a saved snapshot. */
export async function collectRecap(sources: Source[]) {
  const responses = await Promise.allSettled(sources.map(async ({ load }) => {
    const response = await load();
    if (!isObject(response) || !Array.isArray(response.saved)) throw new Error("잘못된 리캡 응답");
    return { local: snapshot(response.local), saved: response.saved.map(snapshot) };
  }));
  const hosts = new Map<string, ReturnType<typeof snapshot>>();
  const live = new Map<string, string>();
  const failed: Source[] = [];
  responses.forEach((result, i) => {
    const source = sources[i]!;
    if (result.status === "rejected") {
      failed.push(source);
      return;
    }
    const { local, saved } = result.value;
    live.set(local.source, source.name || local.source);
    for (const item of [local, ...saved]) {
      if (item.at > (hosts.get(item.source)?.at ?? -1)) hosts.set(item.source, item);
    }
  });
  if (!hosts.size) throw new Error("연결된 호스트의 기록이 없습니다.");
  const recap: Recap = { prompts: 0, sessions: 0, maxPrompts: 0, agents: 0, tokens: 0, agentTokens: 0,
    days: Object.create(null), hours: Array(24).fill(0), models: [] };
  const models = new Map<string, number[]>();
  const labels: string[] = [];
  for (const item of hosts.values()) {
    const label = live.get(item.source) || sources.find(s => s.hostname === item.source)?.name || item.source;
    const time = new Date(item.at + KST_OFFSET).toISOString();
    const saved = live.has(item.source) ? "" : ` · ${time.slice(5, 10)} ${time.slice(11, 16)} 저장`;
    labels.push(`${label} ${format(item.prompts)}개${saved}`);
    recap.prompts += item.prompts;
    recap.sessions += item.sessions;
    recap.agents += item.agents;
    recap.tokens += item.tokens;
    recap.agentTokens += item.agentTokens;
    recap.maxPrompts = Math.max(recap.maxPrompts, item.maxPrompts);
    for (const [day, count] of Object.entries(item.days)) recap.days[day] = (recap.days[day] ?? 0) + count;
    recap.hours = recap.hours.map((count, i) => count + item.hours[i]!);
    for (const { name, months } of item.models) {
      const previous = models.get(name);
      models.set(name, previous ? months.map((count, i) => count + previous[i]!) : months);
    }
  }
  recap.models = Array.from(models, ([name, months]) => ({ name, months }));
  const missing = failed.filter(s => !s.hostname || !hosts.has(s.hostname)).map(s => s.name);
  return { recap, labels, missing };
}

/** 긴 모델 이름은 가장 고르게 나뉘는 하이픈에서 두 줄로 끊어 크게 보여 준다. */
function splitName(name: string): string[] {
  let lines = [name];
  if (name.length <= 8) return lines;
  let longest = name.length;
  for (const match of name.matchAll(/[-\s]/g)) {
    const at = match.index + 1;
    const width = Math.max(at, name.length - at);
    if (at < name.length && width < longest) {
      longest = width;
      lines = [name.slice(0, at), name.slice(at)];
    }
  }
  return lines;
}

function modelPanel({ models, agents, tokens, agentTokens }: Recap): HTMLElement {
  const usage = el("div", "usage",
    el("div", "", "전체 토큰", el("b", "", format(tokens)), el("small", "", "캐시·서브에이전트 포함")),
    el("div", "", "서브에이전트 세션", el("b", "", `${format(agents)}개`), el("small", "", `${format(agentTokens)} 토큰`)));
  const panel = el("section", "models", el("h3", "", "올해 가장 많이 함께한 모델"));
  const ranked = models
    .map((model) => ({ name: model.name.slice(model.name.lastIndexOf("/") + 1) || model.name, months: model.months, total: sum(model.months) }))
    .filter((model) => model.total > 0)
    .sort((a, b) => b.total - a.total);
  const top = ranked[0];
  if (!top) {
    panel.append(el("p", "note", "모델 응답 기록이 아직 없어요."), usage);
    return panel;
  }
  const rest = ranked.slice(NAMED_MODELS);
  const series = ranked.slice(0, NAMED_MODELS).map((model, index) => ({ ...model, color: COLORS[index] ?? REST_COLOR }));
  if (rest.length)
    series.push({
      name: `그 외 ${rest.length}개`,
      months: top.months.map((_, month) => sum(rest.map((model) => model.months[month] ?? 0))),
      total: sum(rest.map((model) => model.total)),
      color: REST_COLOR,
    });

  const lines = splitName(top.name);
  const name = el("p", "top", ...lines.map((line) => el("span", "", line)));
  name.style.setProperty("--chars", String(Math.max(...lines.map((line) => line.length))));

  const totals = top.months.map((_, month) => sum(series.map((model) => model.months[month] ?? 0)));
  const highest = Math.max(...totals);
  const chart = image(el("div", "chart"), `월별 모델 응답 수. ${totals.map((total, month) => `${month + 1}월 ${format(total)}개`).join(", ")}`);
  totals.forEach((total, month) => {
    const stack = el("div", "stack");
    stack.style.height = `${(total / highest) * 100}%`;
    for (const model of series) {
      const count = model.months[month] ?? 0;
      if (!count) continue;
      const part = el("i");
      part.style.flexGrow = String(count);
      part.style.background = model.color;
      part.title = `${month + 1}월 ${model.name} ${format(count)}개`;
      stack.append(part);
    }
    chart.append(el("div", "month", el("div", "track", stack), el("b", "", String(month + 1))));
  });

  const legend = el("ol", "legend", ...series.map((model) => {
    const swatch = el("i");
    swatch.style.background = model.color;
    const label = el("span", "", model.name);
    label.title = model.name;
    return el("li", "", swatch, label, el("b", "", format(model.total)));
  }));
  panel.append(name, el("p", "note", `서브에이전트 포함 ${format(top.total)}회 응답`), usage, chart, legend);
  return panel;
}

function statCard(color: string, title: string, value: number, unit: string): HTMLElement {
  const text = format(value);
  const number = el("p", "value", text, el("small", "", unit));
  number.style.setProperty("--chars", String(text.length));
  return el("section", `card ${color}`, el("h3", "", title), number);
}

function hourCard(hours: number[]): HTMLElement {
  const highest = Math.max(...hours);
  const peak = hours.indexOf(highest);
  const spark = image(el("div", "spark"), `시간대별 프롬프트 수. ${hours.map((count, hour) => `${hour}시 ${format(count)}개`).join(", ")}`);
  hours.forEach((count, hour) => {
    const bar = el("i", highest > 0 && hour === peak ? "peak" : "");
    bar.style.height = highest ? `${(count / highest) * 100}%` : "0";
    bar.title = `${hourLabel(hour)} ${format(count)}개`;
    spark.append(bar);
  });
  const ticks = el("div", "ticks", ...["0시", "6시", "12시", "18시", "23시"].map((tick) => el("span", "", tick)));
  ticks.setAttribute("aria-hidden", "true");
  return el("section", "card lime wide", el("h3", "", "가장 바빴던 시간"),
    el("div", "busy", el("p", "value", highest ? hourLabel(peak) : "기록 없음"), el("div", "", spark, ticks)));
}

function heatCard(days: [string, number][]): HTMLElement {
  const counts = new Map(days);
  const best = days.reduce<[string, number] | undefined>((top, day) => (!top || day[1] > top[1] ? day : top), undefined);
  const today = kstDate(Date.now());
  const start = Date.UTC(YEAR, 0, 1);
  const summary = best ? `${dateLabel(best[0])}에 ${format(best[1])}개로 가장 많았어요` : "기록이 아직 없어요";
  const heat = image(el("div", "heat"), `${YEAR}년 날짜별 프롬프트 수. ${days.length}일 활동. ${summary}`);
  for (let time = start; time < Date.UTC(YEAR + 1, 0, 1); time += DAY) {
    const date = new Date(time).toISOString().slice(0, 10);
    const count = counts.get(date) ?? 0;
    const cell = el("i", date > today ? "later" : "");
    if (time === start) cell.style.gridRowStart = String(new Date(time).getUTCDay() + 1);
    if (best && count) cell.dataset.level = String(Math.ceil(Math.sqrt(count / best[1]) * 4));
    cell.title = `${dateLabel(date)} ${format(count)}개`;
    heat.append(cell);
  }
  return el("section", "card cream wide", el("div", "title", el("h3", "", "하루하루 쌓인 기록"), el("span", "", summary)), heat);
}

function posterBody(recap: Recap): HTMLElement {
  const days = Object.entries(recap.days).filter(([date, count]) => date.startsWith(`${YEAR}-`) && count > 0).sort(([a], [b]) => (a < b ? -1 : 1));
  return el("div", "grid", modelPanel(recap), el("div", "cards",
    statCard("blue", "내 대화 세션", recap.sessions, "개"),
    statCard("pink", "한 세션 최다 프롬프트", recap.maxPrompts, "개"),
    hourCard(recap.hours),
    statCard("red", "보낸 프롬프트", recap.prompts, "개"),
    statCard("mint", "함께한 날", days.length, "일"),
    heatCard(days)));
}

function message(title: string, detail: string, ...extra: Node[]): HTMLElement {
  return el("div", "state", el("strong", "", title), el("p", "note", detail), ...extra);
}

/** 바깥 앱의 전역 스타일과 섞이지 않도록 각각 섀도 루트에 그린다. */
function isolate(parent: HTMLElement, child: HTMLElement): HTMLElement {
  const holder = document.createElement("span");
  const root = holder.attachShadow({ mode: "open" });
  root.append(el("style", "", CSS), child);
  parent.append(holder);
  return holder;
}

/**
 * host에 "RECAP 2026" 버튼을 붙인다. 버튼은 한국 시간 2026년 12월에만 보이고, 열린 창도 해가 바뀌면 닫힌다.
 * load는 창을 열 때와 다시 시도할 때만 부른다. 돌려준 함수는 버튼, 창, 타이머를 모두 치운다.
 */
export function mountRecap(host: HTMLElement, sources: () => Source[]): () => void {
  const mark = el("span", "mark", el("i"), el("i"), el("i"));
  mark.setAttribute("aria-hidden", "true");
  const entry = el("button", "entry", mark, `RECAP ${YEAR}`);
  entry.type = "button";
  entry.setAttribute("aria-haspopup", "dialog");

  const close = el("button", "close");
  close.type = "button";
  close.setAttribute("aria-label", "닫기");
  close.innerHTML = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="m3 3 10 10M13 3 3 13"/></svg>';
  const title = el("h2", "", el("span", "", "CUELO"), " ", el("span", "", `RECAP ${YEAR}`));
  title.id = "title";
  const body = el("div");
  body.setAttribute("aria-live", "polite");
  const dialog = el("dialog", "", el("div", "poster", el("header", "", title, el("p", "thanks", "올해도 고생 많으셨어요"), close), body));
  dialog.setAttribute("aria-labelledby", "title");

  const entryHolder = isolate(host, entry);
  const dialogHolder = isolate(document.body, dialog);
  let request = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const show = async () => {
    const current = ++request;
    const wait = el("div", "wait", el("i"), el("i"), el("i"));
    wait.setAttribute("aria-hidden", "true");
    body.replaceChildren(el("div", "state", wait, el("p", "note", "올해 기록을 모으고 있어요")));
    let next: HTMLElement;
    try {
      const { recap, labels, missing } = await collectRecap(sources());
      const cards = recap.prompts || recap.sessions || recap.models.length || recap.tokens || recap.agents
        ? posterBody(recap)
        : message("아직 올해 기록이 없어요", "CUELO와 나눈 대화가 생기면 여기에 모아 드릴게요.");
      const footer = el("div", "sources", ...labels.map(label => el("span", "", label)));
      if (missing.length) footer.append(el("span", "missing", `집계 제외: ${missing.join(", ")}`));
      next = el("div", "", cards, footer);
    } catch (error) {
      console.error("RECAP 2026", error);
      const retry = el("button", "", "다시 시도");
      retry.type = "button";
      retry.addEventListener("click", () => {
        close.focus();
        void show();
      });
      next = message("기록을 불러오지 못했어요", "잠시 뒤 다시 시도해 주세요.", retry);
    }
    if (current === request) body.replaceChildren(next);
  };

  const sync = () => {
    clearTimeout(timer);
    const now = Date.now();
    const visible = now >= OPENS_AT && now < CLOSES_AT;
    entryHolder.hidden = !visible;
    entry.hidden = !visible;
    if (!visible) dialog.close();
    if (now < CLOSES_AT) timer = setTimeout(sync, Math.min(RECHECK, (visible ? CLOSES_AT : OPENS_AT) - now));
  };

  entry.addEventListener("click", () => {
    sync();
    if (entry.hidden || dialog.open) return;
    dialog.showModal();
    dialog.scrollTop = 0;
    void show();
  });
  close.addEventListener("click", () => dialog.close());
  dialog.addEventListener("pointerdown", (event) => {
    if (event.target === dialog) dialog.close();
  });
  // 창이 열린 동안 바깥 앱의 단축키가 함께 눌리지 않게 한다. Esc 닫기는 브라우저가 처리한다.
  dialog.addEventListener("keydown", (event) => event.stopPropagation());
  dialog.addEventListener("close", () => {
    // close 이벤트는 늦게 온다. 그새 다시 열었다면 새로 그린 내용을 지우지 않는다.
    if (dialog.open) return;
    request++;
    body.replaceChildren();
  });
  document.addEventListener("visibilitychange", sync);
  window.addEventListener("focus", sync);
  sync();

  return () => {
    request++;
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", sync);
    window.removeEventListener("focus", sync);
    dialog.close();
    entryHolder.remove();
    dialogHolder.remove();
  };
}
