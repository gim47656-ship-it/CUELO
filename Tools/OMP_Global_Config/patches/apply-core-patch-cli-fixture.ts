// apply-core-patch-cli-test.ts 의 공통 준비: 살아 있는 설치를 임시 사본으로 복사하고 판정과 실행 도우미를 준다.
// 각 apply-core-patch-cli-part-*.ts 가 이 모듈을 불러 자기 사본을 따로 만든다(부분끼리 상태를 나누지 않는다).
// 살아 있는 설치는 건드리지 않는다. 대상은 임시 폴더로 복사한 사본이고(OMP_CORE_PATCH_TARGET),
// 백업 경로도 임시 홈(USERPROFILE/HOME)으로 갈라 두므로 이 프로세스가 쓰는 파일은 전부
// mkdtemp 아래에 있다.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { corePatchTargetFiles, forkBuild } from "./apply-core-patch.mjs";

export const SCRIPT = resolve(import.meta.dirname, "apply-core-patch.mjs");

/** 전역 npm 위치는 PC마다 다르다. apply-core-patch.mjs 와 같은 순서로 찾는다. */
function resolveCore(): { path: string; pristine: boolean } {
	const env = process.env.OMP_CORE_PATCH_TARGET;
	const root = join(process.env.APPDATA ?? join(homedir(), "AppData/Roaming"), "npm/node_modules");
	const candidates = env
		? [env]
		: [join(root, "cuelo/node_modules/@oh-my-pi/pi-coding-agent"), join(homedir(), "cuelo-run/node_modules/@oh-my-pi/pi-coding-agent"), join(root, "omp-web/node_modules/@oh-my-pi/pi-coding-agent"), join(root, "@oh-my-pi/pi-coding-agent")];
	const hit = candidates.find(p => existsSync(join(p, "src/registry/agent-registry.ts")));
	if (!hit) throw new Error(`CUELO 전역 설치를 찾지 못했다: ${candidates.join(", ")}`);
	// 포크 빌드는 패치 대상이 아니다(패치 도구가 할 일 없음으로 끝난다). 이 시험은 패치 도구 자체를 보므로 순정 npm 사본에서 돈다.
	if (!forkBuild(hit)) return { path: hit, pristine: false };
	const patcherPristine = process.env.CUELO_CI_PATCHER_PRISTINE;
	const pristine = patcherPristine || process.env.CUELO_CI_CORE_PRISTINE || process.env.OMP_CORE_PATCH_BACKUP;
	if (!pristine || !existsSync(join(pristine, "src/registry/agent-registry.ts")) || forkBuild(pristine)) {
		throw new Error(`대상이 포크 빌드다: ${hit}. 패치 도구 시험에는 순정 npm 코어가 필요하다(CUELO_CI_PATCHER_PRISTINE).`);
	}
	return { path: pristine, pristine: Boolean(patcherPristine) };
}

let pass = 0;
let fail = 0;
export function check(name: string, cond: boolean, detail = ""): void {
	if (cond) {
		pass++;
		console.log(`  PASS  ${name}`);
	} else {
		fail++;
		console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
	}
}

const core = resolveCore();
console.log(`원본 ${core.path}`);

export const tmpRoot = mkdtempSync(join(tmpdir(), "omp-core-patch-cli-"));
export const fixture = join(tmpRoot, "target");
export const fakeHome = join(tmpRoot, "home");
export const emptyTarget = join(tmpRoot, "empty");
mkdirSync(fakeHome, { recursive: true });
mkdirSync(emptyTarget, { recursive: true });

// Include version alternates (some targets exist only on one release).
const editFiles = corePatchTargetFiles();
if (editFiles.length === 0) throw new Error("apply-core-patch.mjs 에서 EDITS 대상 파일을 하나도 뽑지 못했다");
export function copyTargets(from: string, to: string): void {
	for (const rel of editFiles) {
		const src = join(from, rel);
		if (!existsSync(src)) continue;
		const dest = join(to, rel);
		mkdirSync(dirname(dest), { recursive: true });
		copyFileSync(src, dest);
	}
}
copyTargets(core.path, fixture);
export const baseEnv = { ...process.env, USERPROFILE: fakeHome, HOME: fakeHome, OMP_CORE_PATCH_TARGET: fixture };

type Run = { code: number | null; out: string };
export function run(args: string[], opts: { env?: NodeJS.ProcessEnv; cwd?: string; script?: string; executable?: string } = {}): Run {
	const r = spawnSync(opts.executable ?? "node", [opts.script ?? SCRIPT, ...args], {
		encoding: "utf8",
		env: opts.env ?? baseEnv,
		cwd: opts.cwd,
	});
	return { code: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

// CI's explicit patcher input is a pristine npm install. Live installs and fallback
// sources may already be patched; normalize only those on the private copy.
if (!core.pristine) {
	const baseline = run(["--revert"]);
	if (baseline.code !== 0) throw new Error(`사본 기준선을 만들지 못했다: code=${baseline.code}\n${baseline.out}`);
}
export const snapshot = new Map(
	editFiles.filter(rel => existsSync(join(fixture, rel))).map(rel => [rel, readFileSync(join(fixture, rel))] as const),
);
console.log(`사본 ${fixture} (${snapshot.size} files)`);

export function fixtureUnchanged(): boolean {
	return [...snapshot].every(([rel, bytes]) => readFileSync(join(fixture, rel)).equals(bytes));
}

/** 임시 사본을 지우고 결과 줄을 찍은 뒤 실패가 있으면 1로 끝낸다. 각 부분 파일의 마지막에 부른다. */
export function finish(): never {
	rmSync(tmpRoot, { recursive: true, force: true });
	console.log(`\n결과: ${pass} pass, ${fail} fail`);
	process.exit(fail === 0 ? 0 : 1);
}

type Roundtrip = readonly [writer: string, reader: string, escaped: boolean];
/** [O] 의 네 변형은 서로 독립이라 두 부분 파일이 둘씩 나눠 돈다. */
export const roundtrips: readonly Roundtrip[] = [["node", process.execPath, false], [process.execPath, "node", false], ["node", process.execPath, true], ["node", "node", true]];

export function checkRoundtrips(variants: readonly Roundtrip[]): void {
	// A deployed Node-applied tree must revert under Bun without borrowing apply's backups.
	// Explicit escaped fixtures also cover helper bodies emitted by older Bun.
	console.log("\n[O] no-backup Node/Bun representation roundtrip and unknown-body refusal");
	for (const [writer, reader, escaped] of variants) {
		const crossRoot = join(tmpRoot, `unicode-${writer === "node" ? "node" : "bun"}-${reader === "node" ? "node" : "bun"}-${escaped}`);
		const crossTarget = join(crossRoot, "target");
		const applyHome = join(crossRoot, "apply-home");
		const revertHome = join(crossRoot, "empty-home");
		mkdirSync(applyHome, { recursive: true });
		mkdirSync(revertHome, { recursive: true });
		for (const [rel, bytes] of snapshot) {
			mkdirSync(dirname(join(crossTarget, rel)), { recursive: true });
			writeFileSync(join(crossTarget, rel), bytes);
		}
		const applyEnv = { ...baseEnv, HOME: applyHome, USERPROFILE: applyHome, OMP_CORE_PATCH_TARGET: crossTarget };
		const revertEnv = { ...applyEnv, HOME: revertHome, USERPROFILE: revertHome };
		const applied = run([], { env: applyEnv, executable: writer });
		if (applied.code !== 0) throw new Error(applied.out);
		if (escaped) {
			for (const [rel, startMarker, endMarker] of [
				["src/tools/learn.ts", "// HANSE: learn lists similar existing memories\nconst", "// HANSE: learn evidence citations"],
				["src/mnemopi/state.ts", "// HANSE: recall provenance note", "/** Renders a recall block"],
			]) {
				const file = join(crossTarget, rel);
				const text = readFileSync(file, "utf8");
				const boundary = rel === "src/tools/learn.ts" && text.includes("const skillField = {")
					? "\nconst learnSchemaBase = type({ ...lessonFields, ...skillField,"
					: endMarker;
				const start = text.indexOf(startMarker), end = text.indexOf(boundary, start);
				if (start < 0 || end <= start) throw new Error(`legacy fixture boundary missing: ${rel}`);
				const body = text.slice(start, end);
				const encoded = body.replace(/[^\x00-\x7f]/g, ch => "\\u" + ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0"));
				if (body === encoded) throw new Error(`legacy fixture has no Unicode: ${rel}`);
				writeFileSync(file, text.slice(0, start) + encoded + text.slice(end));
			}
		}
		const reverted = run(["--revert"], { env: revertEnv, executable: reader });
		check(`${writer} -> ${reader}: no-backup revert succeeds`, reverted.code === 0, reverted.out.slice(-700));
		check(`${writer} -> ${reader}: exact pristine bytes restored`, [...snapshot].every(([rel, bytes]) => readFileSync(join(crossTarget, rel)).equals(bytes)));
		if (reverted.code !== 0) continue;
		const reapply = run([], { env: applyEnv, executable: reader });
		check("reapply/check/idempotent apply after no-backup revert", reapply.code === 0 && run(["--check"], { env: applyEnv, executable: reader }).code === 0 && run([], { env: applyEnv, executable: reader }).out.includes("SKIP"));
		const altered = join(crossTarget, "src/tools/learn.ts");
		const normal = readFileSync(altered, "utf8");
		const changed = normal.replace("const LEARN_SIMILAR_MAX_LINES = 3;", "const LEARN_SIMILAR_MAX_LINES = 4;");
		if (changed === normal) throw new Error("unknown-body fixture anchor missing");
		writeFileSync(altered, changed);
		const stateFile = join(crossTarget, "src/mnemopi/state.ts");
		const normalState = readFileSync(stateFile, "utf8");
		const changedState = normalState.replace("const gone: string[] = [];", 'const gone: string[] = ["local"];');
		if (changedState === normalState) throw new Error("unknown provenance fixture anchor missing");
		writeFileSync(stateFile, changedState);
		const refused = run(["--revert"], { env: revertEnv, executable: reader });
		check("unknown changed helper is refused without backups", refused.code === 1 && readFileSync(altered, "utf8").includes("const LEARN_SIMILAR_MAX_LINES = 4;"), refused.out.slice(-500));
		check("unknown changed provenance is refused without clobbering", refused.code === 1 && readFileSync(stateFile, "utf8").includes('const gone: string[] = ["local"];'));
	}
}
