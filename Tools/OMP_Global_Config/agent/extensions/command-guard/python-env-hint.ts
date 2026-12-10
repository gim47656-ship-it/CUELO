/**
 * 시스템 `python3`에 모듈이 없어 실패한 bash 호출에 관리 Python 환경(`~/.omp/python-env`, eval이 자동으로
 * 고르는 환경)을 안내한다. 근거: 2026-10-14 세션 기록 집계에서 PyMuPDF·openpyxl·Pillow·ezdxf·python-docx가
 * 없어 실패한 호출 28건. 관리 환경에는 설치돼 있다.
 */

const MISSING_PYTHON_MODULE = /ModuleNotFoundError: No module named '([\w.]+)'/;
// `python3`, `python3.12`, `/usr/bin/python3`, `"/usr/bin/python3"`처럼 경로·따옴표를 붙인 호출도 잡는다.
const PYTHON_COMMAND = /(?:^|[\s;&|(/"'])python3?(?:\.\d+)?(?=["'\s;&|)]|$)/m;

/** `managedPython`은 관리 Python 환경의 python 실행 파일이다. 없으면 안내하지 않는다. */
export function pythonEnvHint(command: string, output: string, managedPython: string | undefined): string | undefined {
  const missing = MISSING_PYTHON_MODULE.exec(output);
  if (!missing || !managedPython || !PYTHON_COMMAND.test(command) || command.includes("python-env/bin/python")) return undefined;
  return `[Python env] 시스템 python3에는 '${missing[1]}'이 없다. 관리 Python 환경 \`${managedPython}\`(eval도 이 환경을 쓴다)으로 다시 실행하고, 그래도 없으면 그 환경에 \`-m pip install\`로 넣는다.`;
}
