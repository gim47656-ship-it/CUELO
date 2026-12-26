import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { profileConfigReader } from "./auto-effort";
import { decideAnswerRoute, parseAnswerRouteConfig, type AnswerRouteInput } from "./lib/answer-route";

const ROUTE_KEY = Symbol.for("cuelo.answerRoute");
const readConfig = profileConfigReader(parseAnswerRouteConfig);

/** One process slot read by the patched core before each human Main turn. */
export default function answerRoute(_pi: ExtensionAPI): void {
  Reflect.set(globalThis, ROUTE_KEY, (input: AnswerRouteInput) => decideAnswerRoute(input, readConfig()));
}
