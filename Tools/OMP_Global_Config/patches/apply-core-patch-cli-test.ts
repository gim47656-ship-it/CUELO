// apply-core-patch.mjs 의 실행 경계 검증. 실행(저장소에서):
//   bun run patches/apply-core-patch-cli-test.ts
//
// 이 테스트가 지키는 계약은 셋이다.
//  (1) import 는 아무 일도 하지 않는다. 2026-09-12 실장애: 다른 테스트가 이 파일을
//      import 하자 최상위 코드가 그대로 돌아 전역 설치를 찾아 실제로 패치하고
//      process.exit 로 시험 프로세스까지 끝냈다.
//  (2) 직접 실행의 계약(기본 적용 / --check / --revert 의 출력과 종료 코드)은 그대로다.
//      가드가 너무 엄해 CLI 가 조용히 아무것도 안 하는 쪽으로 깨지는 것이 실제 위험이라
//      상대 경로, 슬래시, 드라이브 문자 소문자까지 실제 호출로 확인한다.
//  (3) 도움말과 잘못된 인자는 적용으로 해석하지 않는다. 대상 파일과 백업을 쓰지 않는다.
//
// 검사는 apply-core-patch-cli-part-*.ts 네 파일에 나눠 있고, 각 부분이 자기 임시 사본을 만들어
// (apply-core-patch-cli-fixture.ts) 서로 독립으로 돈다. 이 파일은 네 부분을 함께 띄워 결과를 합친다.
// bin/ci-local.mjs 의 core 검사는 부분 파일을 직접 나눠 돌린다.
import { readdirSync } from "node:fs";
import { join } from "node:path";

const parts = readdirSync(import.meta.dirname).filter(name => /^apply-core-patch-cli-part-.*\.ts$/.test(name)).sort();
if (parts.length === 0) throw new Error("apply-core-patch-cli-part-*.ts 가 하나도 없다");
const results = await Promise.all(parts.map(async name => {
	const child = Bun.spawn([process.execPath, "run", join(import.meta.dirname, name)], { stdout: "pipe", stderr: "pipe", env: process.env });
	const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
	return { name, out: `${out}${err}`, code };
}));
let pass = 0;
let fail = 0;
for (const { name, out, code } of results) {
	console.log(`--- ${name} (exit ${code}) ---`);
	process.stdout.write(out.endsWith("\n") ? out : `${out}\n`);
	const tally = /결과: (\d+) pass, (\d+) fail/.exec(out);
	if (!tally || (code !== 0 && tally[2] === "0")) fail++;
	if (tally) {
		pass += Number(tally[1]);
		fail += Number(tally[2]);
	}
}
console.log(`\n결과: ${pass} pass, ${fail} fail`);
process.exit(fail === 0 ? 0 : 1);
