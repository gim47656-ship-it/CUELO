import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createHanseSubagentClient } from "@/lib/hanse-subagent-client";
import { installDom, settle } from "@/lib/test-dom";
import type { AuxiliaryDeckView } from "./AuxiliaryDeck";

// installDom의 restore가 아래에서 바꾸는 ResizeObserver까지 되돌린다. CSS는 그 목록에 없어 따로 되돌린다.
const dom = installDom({ width: 390 });
const savedCss = Object.getOwnPropertyDescriptor(globalThis, "CSS");
Object.defineProperty(globalThis, "CSS", { configurable: true, value: { supports: () => false } });
after(async () => {
  if (savedCss) Object.defineProperty(globalThis, "CSS", savedCss);
  else Reflect.deleteProperty(globalThis, "CSS");
  await dom.restore();
});

// happy-dom은 배치를 하지 않으므로 탭 줄의 크기 알림은 시험이 직접 보낸다.
let resize: (width: number) => void = () => assert.fail("the tab row is not observed");
Object.defineProperty(globalThis, "ResizeObserver", {
  configurable: true,
  value: class implements ResizeObserver {
    constructor(private callback: ResizeObserverCallback) {}
    observe(target: Element) {
      if (target.getAttribute("role") !== "tablist") return;
      resize = (width) => this.callback([{
        target, contentRect: new DOMRect(0, 0, width, 44), borderBoxSize: [], contentBoxSize: [], devicePixelContentBoxSize: [],
      }], this);
    }
    unobserve() {}
    disconnect() {}
  },
});
Object.defineProperty(globalThis, "DOMRect", { configurable: true, value: dom.window.DOMRect });
after(() => Reflect.deleteProperty(globalThis, "DOMRect"));

const { createRoot } = await import("react-dom/client");
const { I18nProvider } = await import("@/hooks/useI18n");
const { AuxiliaryDeck } = await import("./AuxiliaryDeck");

const labels: Record<AuxiliaryDeckView, string> = {
  turn: "turn", files: "files", process: "process", subagents: "subagents",
  sidechat: "sidechat", resource: "resource", efficiency: "efficiency", memory: "memory", plugins: "plugins",
};

test("a narrower tab row scrolls the selected tab into view and otherwise keeps the manual position", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const client = createHanseSubagentClient();
  const show = (activeView: AuxiliaryDeckView) => settle(() => root.render(
    <I18nProvider>
      <AuxiliaryDeck activeView={activeView} onViewChange={() => {}} viewLabels={labels} liveSubagents={[]}
        sessionId={null} sessionPath={null} subagentClient={client}
        turnSlot={null} processSlot={null} fileSlot={null} sideChatSlot={null} resourceSlot={null}
        efficiencySlot={null} pluginsSlot={null} memorySlot={null} />
    </I18nProvider>,
  ));
  try {
    await show("efficiency");
    const list = host.querySelector<HTMLElement>('[role="tablist"]');
    assert.ok(list);
    // 탭 하나를 100px로 놓는다. Seed 자체의 선택 스크롤은 여기서 보지 않는다.
    let width = 600;
    list.scrollTo = () => {};
    list.getBoundingClientRect = () => new DOMRect(0, 0, width, 44);
    const narrow = (next: number) => { width = next; resize(next); };
    const place = () => list.querySelectorAll<HTMLElement>('[role="tab"]').forEach((tab, index) => {
      tab.getBoundingClientRect = () => new DOMRect(index * 100 - list.scrollLeft, 0, 100, 44);
    });
    place();

    narrow(600);
    assert.equal(list.scrollLeft, 0);
    narrow(340); // 다섯째 탭(efficiency)이 가려진다
    assert.equal(list.scrollLeft, 200); // 필요한 160px 이상인 첫 탭 시작점(브라우저는 끝에서 멈춘다)
    list.scrollLeft = 0; // 사용자가 손으로 넘긴 위치
    await show("efficiency");
    narrow(340);
    assert.equal(list.scrollLeft, 0);

    await show("turn");
    place();
    list.scrollLeft = 60;
    narrow(320); // 왼쪽에 가려진 탭은 시작점으로
    assert.equal(list.scrollLeft, 0);
    await show("process");
    list.scrollLeft = 30;
    narrow(260); // 필요한 40px 이상인 첫 탭 시작점
    assert.equal(list.scrollLeft, 100);
  } finally {
    await settle(() => root.unmount());
  }
});
