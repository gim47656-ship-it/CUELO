// read 전달 범위 회귀(2026-10-04). read 도구 결과가 모델에 가는 실제 경로(ReadTool.execute → postProcessToolResult)에서
// 안내문이 실제로 전달한 범위만 말하는지 본다.
// [과장] hashline 모드에서 첫 줄이 read 예산보다 크면 본문은 거부 문구뿐인데 "partial, 150.0KB" 전달로 보고했다 → 0 B.
// [보존] :raw 의 첫 줄 preview 크기 보고, 첫 줄 미전달 시 재개 offset 미제공, 전달 단계 재잘림(spill)에서 재개 offset이
//        실제 마지막 전달 행 다음이고 전달한 범위를 안내가 그대로 밝힌다(18.12.3 부터 upstream 은 중간 생략 대신 줄 경계에서 멈춘다).
// [안내] 2026-10-17: 'file:1484:1545' 같은 범위 문법 실수의 not-found 오류에 바른 범위 형태(:N-M, :N+K)를 덧붙인다.
// patch는 임시 source fixture에만 적용한다. READ_COVERAGE_BASELINE=1 이면 target 설치본 원본을 읽는다(수정 전 RED 확인용).
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

if (!process.env.OMP_READ_COVERAGE_ROOT) {
	const root = mkdtempSync(join(tmpdir(), "omp-read-coverage-"));
	const home = join(root, "home");
	mkdirSync(home);
	let exitCode = 1;
	try {
		const child = Bun.spawnSync([process.execPath, import.meta.path], {
			cwd: process.cwd(),
			env: {
				...process.env,
				HOME: home,
				CUELO_REAL_HOME: homedir(),
				USERPROFILE: home,
				PI_CODING_AGENT_DIR: join(home, ".omp", "agent"),
				OMP_PROFILE: "",
				PI_PROFILE: "",
				OMP_READ_COVERAGE_ROOT: root,
			},
			stdout: "inherit",
			stderr: "inherit",
		});
		exitCode = child.exitCode ?? 1;
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
	process.exit(exitCode);
}

const root = join(process.env.APPDATA ?? join(homedir(), "AppData/Roaming"), "npm/node_modules");
const core = process.env.OMP_CORE_PATCH_TARGET ?? [join(root, "cuelo/node_modules/@oh-my-pi/pi-coding-agent"), join(process.env.CUELO_REAL_HOME ?? homedir(), "cuelo-run/node_modules/@oh-my-pi/pi-coding-agent"), join(root, "omp-web/node_modules/@oh-my-pi/pi-coding-agent")].find(dir => existsSync(dir)) ?? join(root, "cuelo/node_modules/@oh-my-pi/pi-coding-agent");
const script = resolve(import.meta.dirname, "apply-core-patch.mjs");
const temp = process.env.OMP_READ_COVERAGE_ROOT;
const fixture = join(temp, "target");
const patchHome = join(temp, "patch-home");
const toUrl = (path: string) => path.replace(/\\/g, "/");
const baseline = process.env.READ_COVERAGE_BASELINE === "1";
let passes = 0;
let failures = 0;
function check(label: string, ok: boolean, detail: string): void {
	console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${ok ? "" : ` — ${detail}`}`);
	ok ? passes++ : failures++;
}

import { corePatchTargetFiles } from "./apply-core-patch.mjs";

if (!existsSync(join(core, "src/tools/read.ts"))) throw new Error(`코어 원본을 찾지 못했다: ${core}`);
const pristine = process.env.OMP_CORE_PATCH_BACKUP;
for (const path of ["package.json", ...corePatchTargetFiles()]) {
	const backup = pristine ? join(pristine, path) : undefined;
	const original = backup && existsSync(backup) ? backup : join(core, path);
	if (!existsSync(original)) continue;
	const target = join(fixture, path);
	mkdirSync(dirname(target), { recursive: true });
	copyFileSync(original, target);
}
mkdirSync(patchHome, { recursive: true });
const applied = spawnSync("node", [script], {
	encoding: "utf8",
	env: { ...process.env, OMP_CORE_PATCH_TARGET: fixture, HOME: patchHome, USERPROFILE: patchHome },
});
if (applied.status !== 0) throw new Error(`격리 패치 실패 (${applied.status}):\n${applied.stdout}\n${applied.stderr}`);
console.log(`격리 패치 exit ${applied.status}${baseline ? " (기준선: 설치본 원본을 읽는다)" : ""}`);

const corePackage = basename(core);
Bun.plugin({
	name: "read-coverage-fixture",
	setup(build) {
		build.onLoad({ filter: /[/\\]@oh-my-pi[/\\][\w-]+[/\\].+\.ts$/ }, args => {
			const [pkg, ...rest] = toUrl(args.path).split("/@oh-my-pi/").at(-1)!.split("/");
			const patched = pkg === corePackage ? join(fixture, ...rest) : join(fixture, "..", pkg!, ...rest);
			const contents = readFileSync(baseline || !existsSync(patched) ? args.path : patched, "utf8");
			if (args.path.endsWith(".d.ts")) return { exports: { default: contents }, loader: "object" };
			return { contents, loader: "ts" };
		});
	},
});
// Module roots are runtime-selected by OMP_CORE_PATCH_TARGET, so these cannot be static imports.
const { setAgentDir } = await import(toUrl(join(dirname(core), "pi-utils/src/dirs.ts")));
setAgentDir(join(process.env.HOME!, ".omp", "agent"));
const { Settings } = await import(toUrl(join(core, "src/config/settings.ts")));
const { ReadTool } = await import(toUrl(join(core, "src/tools/read.ts")));
const { postProcessToolResult } = await import(toUrl(join(core, "src/tools/output-meta.ts")));

const files = join(temp, "files");
mkdirSync(files, { recursive: true });
const settings = Settings.isolated({ "edit.mode": "hashline" });
const artifacts = new Map<string, string>();
const sessionManager = {
	saveArtifact: async (text: string) => {
		const id = String(artifacts.size + 1);
		artifacts.set(id, text);
		return id;
	},
};
// ReadTool이 이 읽기 경로에서 쓰는 session 필드만 둔다. 나머지는 undefined(선택 기능 꺼짐).
const session = new Proxy({ cwd: files, hasUI: false, settings } as Record<string, unknown>, {
	get: (target, key) => (key in target ? target[key as string] : undefined),
});
const tool = new ReadTool(session as never);
async function delivered(path: string): Promise<string> {
	const context = { sessionManager, settings } as never;
	const result = await postProcessToolResult(await tool.execute("call", { path }, undefined, undefined, context), "read", context);
	return result.content.map((block: { text?: string }) => block.text ?? "").join("\n");
}
const row = (n: number, width: number) => `L${String(n).padStart(5, "0")} ${"x".repeat(width - 7)}`;

// 첫 줄 200KB JSON + 짧은 줄 20개. read 예산은 max(50KB, 300줄 × 512B) = 150KB다.
writeFileSync(join(files, "first.json"), `${JSON.stringify({ blob: "y".repeat(200_000) })}\n${Array.from({ length: 20 }, (_, i) => row(i + 2, 40)).join("\n")}\n`);
const hashline = await delivered("first.json");
// 18.16.0 (#16595): a line wider than tools.outputMaxColumns is shown cut to that width and paging goes on past it,
// so the first line is no longer withheld; the claim to guard is then that every row arrives with the :raw recovery
// notice and nothing reports a partial or budget-sized delivery.
if (readFileSync(join(core, "src/tools/read.ts"), "utf8").includes("column-capped")) {
	check(
		"hashline: 열 폭으로 자른 첫 줄 뒤 나머지 행을 모두 내고 :raw 복구 안내만 붙인다",
		hashline.includes(`1:{"blob":"${"y".repeat(100)}`) && !hashline.includes("y".repeat(1000)) && hashline.includes("21:L00021") &&
			/Use :raw:1-1 to read line 1 uncut/.test(hashline) &&
			!/partial,/.test(hashline) && !/150\.0KB of/.test(hashline),
		JSON.stringify(hashline.slice(-200)),
	);
} else {
	check(
		"hashline: 첫 줄을 내지 않았으면 전달량을 0B로 보고한다",
		!hashline.includes("y".repeat(100)) && /partial, 0B of 195\.3KB/.test(hashline) && !/150\.0KB of/.test(hashline),
		JSON.stringify(hashline.slice(-200)),
	);
}
check("hashline: 첫 줄 미전달이면 다음 행 재개 offset을 권하지 않는다", !/Use :\d+ to continue/.test(hashline), JSON.stringify(hashline.slice(-200)));
const raw = await delivered("first.json:raw");
check(
	":raw: 첫 줄 preview는 그대로 실리고 재개 offset은 없다",
	raw.includes("y".repeat(1000)) && !/Use :\d+ to continue/.test(raw),
	JSON.stringify(raw.slice(-200)),
);

// 300줄 창이 read 예산(150KB)은 통과하지만 전달 단계 spill(50KB)에서 다시 잘린다.
writeFileSync(join(files, "wide.txt"), `${Array.from({ length: 2000 }, (_, i) => row(i + 1, 400)).join("\n")}\n`);
const wide = await delivered("wide.txt:100-");
const shown = [...wide.matchAll(/L(\d{5})/g)].map(match => Number(match[1]));
const resume = Number(wide.match(/Use (?:wide\.txt)?:(\d+)-? to continue/)?.[1]);
check(
	"spill 재잘림: 재개 offset은 실제로 전달한 마지막 행 바로 다음이다",
	shown.length > 0 && resume === shown.at(-1)! + 1,
	`last=${shown.at(-1)} resume=${resume}`,
);
check(
	"spill 재잘림: 중간 행을 건너뛰지 않고 전달한 범위를 안내가 그대로 밝힌다",
	shown.length > 1 &&
		shown.every((n, i) => i === 0 || n === shown[i - 1]! + 1) &&
		!/elided/.test(wide) &&
		new RegExp(`Showing lines ${shown[0]}-${shown.at(-1)} of 2000`).test(wide),
	JSON.stringify(wide.slice(-240)),
);

// 범위 문법 실수(2026-10-17 실측 'file:1484:1545'): splitter 가 ':1545' 만 떼어 'file:1484' 를 찾다 실패했고, 안내는
// 같은 폴더 파일명 후보뿐이었다. 그 후보는 그대로 두고, 첫 콜론 앞이 실제 파일이면 바른 범위 형태를 덧붙인다.
writeFileSync(join(files, "range.txt"), `${Array.from({ length: 30 }, (_, i) => row(i + 1, 20)).join("\n")}\n`);
async function readError(path: string): Promise<string> {
	try {
		return `delivered: ${await delivered(path)}`;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}
const colonRange = await readError("range.txt:3:7");
check(
	":N:M 범위: 바른 형태 range.txt:3-7 을 안내하고 같은 폴더 후보도 그대로 싣는다",
	colonRange.includes("range.txt:3-7") && colonRange.includes("same folder has: range.txt"),
	JSON.stringify(colonRange),
);
const trailingColon = await readError("range.txt:3:");
check("숫자 둘이 아닌 꼬리: 선택자 형태(:N-M, :N+K)를 안내한다", /':3:' is not a read selector \(use :N-M, :N\+K/.test(trailingColon), JSON.stringify(trailingColon));
const missingFile = await readError("absent.txt:3-7");
check("범위는 바르고 파일만 없으면 범위 안내를 붙이지 않는다", missingFile.includes("not found") && !missingFile.includes("' exists;"), JSON.stringify(missingFile));

console.log(`\n결과: ${passes} pass, ${failures} fail`);
process.exit(failures === 0 ? 0 : 1);
