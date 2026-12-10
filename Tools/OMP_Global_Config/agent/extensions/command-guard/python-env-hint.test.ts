import { expect, test } from "bun:test";

import { pythonEnvHint } from "./python-env-hint";

const MANAGED = "/opt/omp/python-env/bin/python";
const NO_FITZ = "Traceback (most recent call last):\n  File \"<string>\", line 1, in <module>\nModuleNotFoundError: No module named 'fitz'";

test("시스템 python3의 모듈 없음은 관리 환경 경로와 모듈 이름을 알려 준다", () => {
  const hint = pythonEnvHint('python3 -c "import fitz"', NO_FITZ, MANAGED);
  expect(hint).toContain("'fitz'");
  expect(hint).toContain(MANAGED);
  expect(pythonEnvHint("/usr/bin/python3 -c 'import fitz'", NO_FITZ, MANAGED)).toContain("'fitz'");
  expect(pythonEnvHint("\"/usr/bin/python3\" -c 'import fitz'", NO_FITZ, MANAGED)).toContain("'fitz'");
});

test("관리 환경이 없거나 이미 그 환경을 쓴 명령이면 안내하지 않는다", () => {
  expect(pythonEnvHint('python3 -c "import fitz"', NO_FITZ, undefined)).toBeUndefined();
  expect(pythonEnvHint('~/.omp/python-env/bin/python -c "import fitz"', NO_FITZ, MANAGED)).toBeUndefined();
  expect(pythonEnvHint("bun run x.ts", NO_FITZ, MANAGED)).toBeUndefined();
});
