import { homedir } from "node:os";
import { basename, isAbsolute, resolve } from "node:path";

export interface GuardContext {
  /** bash tool_call이 지정한 cwd. 없으면 세션 cwd. */
  cwd?: string;
  /** 주어진 디렉터리가 세션 저장소와 같은 git 저장소인지. 미제공이면 차단. */
  isSessionRepository?: (dir: string) => boolean;
  /**
   * 주어진 디렉터리를 하네스가 Windows `git.exe`로 다루는지(WSL의 `/mnt/<드라이브>` 저장소). 미제공이면 판정하지 않는다.
   */
  usesWindowsGit?: (dir: string) => boolean;
  /**
   * 주어진 디렉터리(아직 없을 수 있다)가 git이 찾는 어느 저장소에도 속하지 않음이 증명되는지. 미제공이면 판정하지 않는다.
   * `isSessionRepository`가 막는 대상 중 이것이 참인 곳의 add·commit·commit-tree·update-ref만 허용한다(push는 제외).
   */
  isOutsideRepository?: (dir: string) => boolean;
  /**
   * 주어진 디렉터리(아직 없을 수 있다)가 임시 루트(/tmp·os.tmpdir()) 아래의 실제 경로이고 세션 작업 트리가 아닌지.
   * 미제공이면 임시 면제를 쓰지 않는다. 그 아래 작업 트리를 버리는 checkout·switch·restore·worktree remove만 허용한다.
   */
  isTemporaryDirectory?: (dir: string) => boolean;
  /**
   * 주어진 경로가 실제 경로 기준으로 CUELO 소스·설치본 밖임이 증명되는지. `use`는 wrangler가 그 경로를 쓰는 방식이다:
   * `directory`·`file`은 지금 있어야 하고, `project`는 거기에 더해 그 폴더부터 실제 경로의 조상으로 올라가며 찾는 설정 파일도
   * 밖이어야 하며, `argument`는 아직 없어도 된다(가장 가까운 기존 조상으로 본다). 미제공이면 증명하지 않는다: 배포를 막는다.
   */
  isOutsideCuelo?: (path: string, use: WranglerPathUse) => boolean;
  /** 인자 없는 mktemp가 만드는 위치. 미제공이면 /tmp다. */
  temporaryRoot?: string;
}

/** wrangler 배포가 경로를 쓰는 방식. `GuardContext.isOutsideCuelo` 참고. */
export type WranglerPathUse = "directory" | "project" | "file" | "argument";

/**
 * 한 명령 전체(하위 셸 포함)가 앞 세그먼트에서 바꾼 파일 시스템 위치. 실행 전 관측에 기댄 판정을 그 위치에 쓰지 않는다.
 * 하위 셸(`bash -c`)이 만든 것도 바깥 명령의 뒤 세그먼트에 보여야 하므로 한 객체를 참조로 넘긴다. ""는 어디든이다.
 */
interface CommandEffects {
  /** `git worktree add`가 만든 worktree. 세션 저장소의 것이므로 "저장소 밖" 추론을 쓰지 않는다. */
  addedWorktrees: string[];
  /** `ln`·`mv`·`cp`·`rsync`의 피연산자. 심볼릭 링크일 수 있어 실행 전 실제 경로 판정(임시·저장소 밖)을 쓰지 않는다. */
  relinked: string[];
  /**
   * 명령 글(역슬래시·따옴표를 뺀 것)이 git의 저장소 찾기를 바꿀 수 있는 것을 언급한다(`.git` 경로, `gitdir:`, `--git-dir`·
   * `--work-tree`·`--separate-git-dir`, GIT_* 위치 변수, core.worktree). 같은 명령이 `.git` 링크·파일을 만들면 실행 전
   * "저장소 밖"·"임시 작업 트리" 관측이 틀리므로 그 두 면제를 쓰지 않는다.
   */
  repositoryRedirect: boolean;
}

const REPOSITORY_REDIRECT =
  /--git-dir|--work-tree|--separate-git-dir|gitdir|core\.worktree|\bGIT_(?:DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CEILING_DIRECTORIES|DISCOVERY_ACROSS_FILESYSTEM)\b|(?:^|[\s/=:;&|(<>])\.git(?![\w.-])/i;

/**
 * git이 저장소를 찾지 못했을 때의 stderr 전체(LC_ALL=C)인가. 일반형(git 2.43.0 실측)과 파일 시스템 경계형(setup.c)만 받는다.
 * 다른 진단(소유권 의심 등)이 경로 속에 이 문구를 담아도 통째로 같아야 하므로 "어느 저장소도 아님"의 증명으로 쓰지 않는다.
 */
export function isNotRepositoryDiagnostic(stderr: string): boolean {
  return /^fatal: not a git repository \((?:or any of the parent directories\): \.git|or any parent up to mount point [^\n]*\)\nStopping at filesystem boundary \(GIT_DISCOVERY_ACROSS_FILESYSTEM not set\)\.)\n?$/.test(
    stderr,
  );
}

/** 한 세그먼트를 판정할 때의 위치 정보: 앞서 대입한 변수 중 경로로 확정한 값과 같은 명령이 바꾼 위치. */
interface SegmentContext extends GuardContext {
  variables?: ReadonlyMap<string, string>;
  effects?: CommandEffects;
  /** 명령(또는 그것을 부른 바깥 명령)이 GIT_DIR·GIT_WORK_TREE를 써 위치가 저장소를 정하지 않는다. 위치에 기댄 면제를 쓰지 않는다. */
  locationOverridden?: boolean;
}

/** `path`가 `bases` 중 하나이거나 그 아래인가. ""는 어디든이다. */
function withinAny(path: string, bases: readonly string[]): boolean {
  return bases.some((base) => base === "" || path === base || path.startsWith(`${base}/`));
}

type Separator = ";" | "&&" | "||" | "|" | "&" | "\n";

interface ShellToken {
  value: string;
  quoted: boolean;
}

interface Heredoc {
  delimiter: string;
  /** 구분자에 따옴표·역슬래시가 있으면 본문은 확장 없이 그대로다. */
  quoted: boolean;
  stripTabs: boolean;
  /** `<<` 뒤 줄바꿈부터 구분자 줄 앞까지. 줄바꿈을 만나기 전에는 비어 있다. */
  body: string;
}

interface ShellSegment {
  tokens: ShellToken[];
  separatorBefore?: Separator;
  /** 괄호 subshell 깊이. `cd`의 효과는 같은 깊이 이하로만 이어진다. */
  depth: number;
  /** 열려 있는 괄호들의 번호(바깥부터). 깊이가 같아도 번호가 다르면 다른 subshell이다. */
  groups: readonly number[];
  /** 따옴표 밖·큰따옴표 안 `$(…)`·백틱 명령 치환의 본문(작은따옴표 안과 `\$`는 제외). */
  substitutions: string[];
  /** 이 세그먼트의 stdin으로 들어가는 heredoc. */
  heredocs: Heredoc[];
  /** `<<<` here-string 값. */
  hereStrings: string[];
}

interface TokenizedShell {
  segments: ShellSegment[];
  /** 실행 세그먼트에 붙지 않은 치환 본문(`> $(…)`처럼 리다이렉션 대상 등). */
  loose: string[];
}

interface Invocation {
  index: number;
  name: string;
}

interface GitInvocation {
  subcommand: string;
  args: string[];
  globalArgs: string[];
}

type StringLookup = Readonly<Record<string, true>>;

const GIT_GLOBAL_OPTIONS_WITH_VALUE: StringLookup = {
  "-c": true,
  "-C": true,
  "--config-env": true,
  "--exec-path": true,
  "--git-dir": true,
  "--namespace": true,
  "--super-prefix": true,
  "--work-tree": true,
};

const CLI_OPTIONS_WITH_VALUE: StringLookup = {
  "--config": true,
  "--cwd": true,
  "--dir": true,
  "--filter": true,
  "--prefix": true,
  "--project": true,
  "--repo": true,
  "--repository": true,
  "--workspace": true,
  "-C": true,
  "-R": true,
  "-c": true,
  "-w": true,
};

const FINALIZER_OWNED_GIT_COMMANDS: StringLookup = {
  add: true,
  commit: true,
  "commit-tree": true,
  push: true,
  "update-ref": true,
};

/** 세션 저장소의 이력을 다시 쓰거나 합치는 하위 명령. 세션 브랜치를 대상 위로 옮기는 일은 git_integrate가 맡는다. */
const INTEGRATOR_OWNED_GIT_COMMANDS: StringLookup = {
  merge: true,
  pull: true,
  rebase: true,
};

/** 저장소 없이 도는 git 하위 명령. 어느 git으로 돌려도 index를 건드리지 않는다. */
const REPOSITORY_FREE_GIT_COMMANDS: StringLookup = {
  help: true,
  version: true,
};

const DB_CLIENTS: StringLookup = {
  duckdb: true,
  "invoke-sqlcmd": true,
  mariadb: true,
  mysql: true,
  psql: true,
  sqlite3: true,
  sqlcmd: true,
  sqlplus: true,
};

const SQLITE_OPTIONS_WITH_VALUE: StringLookup = {
  "-cmd": true,
  "-init": true,
  "-separator": true,
};

/** `.`·`..`를 몇 단계든 오른 폴더와 그 전체 글롭(`..`, `../../`, `../*`, `*`). */
const BROAD_RELATIVE_PATH = /^(?:\.\.?\/+)*(?:\.\.?|\*\*?(?:\/\*)?)?$/;

const BROAD_PATHS: StringLookup = {
  "/": true,
  "/*": true,
  "~": true,
  "~/": true,
  "~/*": true,
  "~/**": true,
  "~/**/*": true,
};

const BROAD_ENVIRONMENT_PATHS: StringLookup = {
  "$HOME": true,
  "$HOME/": true,
  "$HOME/*": true,
  "$HOME/**": true,
  "${HOME}": true,
  "${HOME}/": true,
  "${HOME}/*": true,
  "${HOME}/**": true,
  "$PWD": true,
  "$PWD/": true,
  "$PWD/*": true,
  "$PWD/**": true,
  "${PWD}": true,
  "${PWD}/": true,
  "${PWD}/*": true,
  "${PWD}/**": true,
  "%CD%": true,
  "%CD%/": true,
  "%CD%/*": true,
  "%CD%/**": true,
  "%USERPROFILE%": true,
  "%USERPROFILE%/": true,
  "%USERPROFILE%/*": true,
  "%USERPROFILE%/**": true,
};

const INVOCATION_PREFIXES: StringLookup = {
  "!": true,
  "&": true,
  "{": true,
  "}": true,
  do: true,
  elif: true,
  else: true,
  if: true,
  then: true,
  until: true,
  while: true,
};

const ENV_OPTIONS_WITH_VALUE: StringLookup = {
  "--chdir": true,
  "--unset": true,
  "-C": true,
  "-u": true,
};

const REMOVE_ITEM_PATH_OPTIONS: StringLookup = {
  "-literalpath": true,
  "-path": true,
};

const REMOVE_ITEM_OPTIONS_WITH_VALUE: StringLookup = {
  "-credential": true,
  "-exclude": true,
  "-filter": true,
  "-include": true,
  "-stream": true,
};

const PACKAGE_EXECUTORS: StringLookup = {
  bunx: true,
  npx: true,
  pnpx: true,
};

const PACKAGE_MANAGERS: StringLookup = {
  bun: true,
  npm: true,
  pnpm: true,
  yarn: true,
};

const POWERSHELL_OPTIONS_WITH_VALUE: StringLookup = {
  "-configurationname": true,
  "-ep": true,
  "-executionpolicy": true,
  "-inputformat": true,
  "-outputformat": true,
  "-settingsfile": true,
  "-version": true,
  "-windowstyle": true,
  "-wd": true,
  "-workingdirectory": true,
};

const GH_RELEASE_MUTATIONS: StringLookup = {
  create: true,
  delete: true,
  edit: true,
  upload: true,
};

const DEPLOY_TARGET_RUNNERS: StringLookup = {
  just: true,
  make: true,
  task: true,
};

const SCRIPT_INTERPRETERS: StringLookup = {
  bash: true,
  deno: true,
  node: true,
  python: true,
  python3: true,
  sh: true,
  zsh: true,
};

const POWERSHELL_COMMAND_OPTIONS: StringLookup = {
  "-c": true,
  "-command": true,
  "-commandwithargs": true,
};

interface WrapperSpec {
  optionsWithValue: StringLookup;
  /** 옵션 뒤, 감싸는 명령 앞에 오는 위치 인자 수(`taskset <mask>`, `flock <lockfile>`). */
  positionals: number;
  /** `--help`·`--version`이면 감싼 명령을 실행하지 않는다고 보는 래퍼. 나머지는 옵션 해석이 어긋나도 감싼 명령을 놓치지 않게 계속 찾는다. */
  helpExits?: true;
}

/** 뒤따르는 명령을 그대로 실행하는 래퍼. 옵션 형태는 각 명령의 실제 CLI를 따른다. */
const EXEC_WRAPPERS: Readonly<Record<string, WrapperSpec>> = {
  builtin: { optionsWithValue: {}, positionals: 0 },
  exec: { optionsWithValue: { "-a": true }, positionals: 0 },
  nohup: { optionsWithValue: {}, positionals: 0, helpExits: true },
  sudo: {
    optionsWithValue: {
      "-a": true, "--auth-type": true, "-C": true, "--close-from": true, "-c": true, "--login-class": true,
      "-D": true, "--chdir": true, "-g": true, "--group": true, "-h": true, "--host": true, "-p": true, "--prompt": true,
      "-R": true, "--chroot": true, "-r": true, "--role": true, "-T": true, "--command-timeout": true,
      "-t": true, "--type": true, "-U": true, "--other-user": true, "-u": true, "--user": true,
    },
    positionals: 0,
  },
  time: { optionsWithValue: { "--format": true, "--output": true, "-f": true, "-o": true }, positionals: 0, helpExits: true },
  timeout: {
    optionsWithValue: { "--kill-after": true, "--signal": true, "-k": true, "-s": true },
    positionals: 1,
    helpExits: true,
  },
  "systemd-run": {
    optionsWithValue: {
      "-p": true, "--property": true, "-E": true, "--setenv": true, "-u": true, "--unit": true,
      "--slice": true, "--working-directory": true, "--uid": true, "--gid": true, "--description": true,
      "--service-type": true, "-H": true, "--host": true, "-M": true, "--machine": true,
      "--nice": true, "--on-calendar": true, "--on-active": true, "--on-boot": true, "--on-startup": true,
      "--on-unit-active": true, "--on-unit-inactive": true, "--timer-property": true, "--path-property": true,
      "--socket-property": true, "--expand-environment": true,
    },
    positionals: 0,
  },
  nice: { optionsWithValue: { "-n": true, "--adjustment": true }, positionals: 0 },
  setsid: { optionsWithValue: {}, positionals: 0 },
  ionice: {
    optionsWithValue: { "-c": true, "--class": true, "-n": true, "--classdata": true },
    positionals: 0,
  },
  stdbuf: {
    optionsWithValue: { "-i": true, "-o": true, "-e": true, "--input": true, "--output": true, "--error": true },
    positionals: 0,
  },
  taskset: { optionsWithValue: {}, positionals: 1 },
  chrt: { optionsWithValue: {}, positionals: 1 },
  flock: {
    optionsWithValue: { "-w": true, "--wait": true, "--timeout": true, "-E": true, "--conflict-exit-code": true },
    positionals: 1,
  },
  xargs: {
    optionsWithValue: {
      "-a": true, "--arg-file": true, "-d": true, "--delimiter": true, "-E": true, "--eof": true, "-I": true,
      "-L": true, "--max-lines": true, "-n": true, "--max-args": true, "-P": true, "--max-procs": true,
      "-s": true, "--max-chars": true,
    },
    positionals: 0,
  },
  doas: { optionsWithValue: { "-u": true, "-C": true }, positionals: 0 },
};

/** 명령 문자열을 `-c`로 받아 셸로 실행하는 인터프리터. */
const SHELLS: StringLookup = {
  ash: true,
  bash: true,
  dash: true,
  fish: true,
  ksh: true,
  mksh: true,
  sh: true,
  zsh: true,
};

/** 최대 중첩 깊이(`bash -c`·`$(…)`·heredoc 본문). 넘으면 더 파고들지 않는다. */
const MAX_NESTING = 5;

const WRANGLER_OPTIONS_WITH_VALUE: StringLookup = {
  ...CLI_OPTIONS_WITH_VALUE,
  "--env": true,
  "-e": true,
};

/** `-c` 없이 wrangler가 폴더마다 찾는 설정 파일(배포 설정을 다른 파일로 돌리는 `.wrangler/deploy/config.json` 포함). */
export const WRANGLER_CONFIG_NAMES = ["wrangler.toml", "wrangler.json", "wrangler.jsonc", ".wrangler/deploy/config.json"] as const;

/** 패키지 러너가 도구 이름 앞에서 값을 받는 옵션. */
const PACKAGE_RUNNER_OPTIONS_WITH_VALUE: StringLookup = {
  ...CLI_OPTIONS_WITH_VALUE,
  "--package": true,
  "-p": true,
};

// npm @npmcli/config definitions: non-boolean options and their value-taking short aliases.
const NPM_OPTIONS_WITH_VALUE: StringLookup = {
  "--_auth": true, "--access": true, "--allow-directory": true, "--allow-file": true,
  "--allow-git": true, "--allow-remote": true, "--allow-scripts": true, "--also": true,
  "--audit-level": true, "--auth-type": true, "--before": true, "--browser": true,
  "--ca": true, "--cache": true, "--cache-max": true, "--cache-min": true, "--cafile": true,
  "--call": true, "-c": true, "--cert": true, "--cidr": true, "--cpu": true,
  "--depth": true, "--diff": true, "--diff-dst-prefix": true, "--diff-src-prefix": true,
  "--diff-unified": true, "--editor": true, "--expect-result-count": true, "--expires": true,
  "--fetch-retries": true, "--fetch-retry-factor": true, "--fetch-retry-maxtimeout": true,
  "--fetch-retry-mintimeout": true, "--fetch-timeout": true, "--git": true, "--globalconfig": true,
  "--heading": true, "--https-proxy": true, "--include": true,
  "--init-author-email": true, "--init-author-name": true, "--init-author-url": true,
  "--init-license": true, "--init-module": true, "--init-type": true, "--init-version": true,
  "--init.author.email": true, "--init.author.name": true, "--init.author.url": true,
  "--init.license": true, "--init.module": true, "--init.version": true,
  "--install-strategy": true, "--key": true, "--libc": true, "--local-address": true,
  "--location": true, "-L": true, "--lockfile-version": true, "--loglevel": true,
  "--logs-dir": true, "--logs-max": true, "--name": true, "--maxsockets": true,
  "--message": true, "-m": true, "--min-release-age": true, "--min-release-age-exclude": true,
  "--node-gyp": true, "--node-options": true, "--noproxy": true, "--omit": true,
  "--only": true, "--orgs": true, "--os": true, "--otp": true, "--package": true,
  "--pack-destination": true, "--packages": true, "--prefix": true, "-C": true,
  "--preid": true, "--provenance-file": true, "--proxy": true, "--registry": true,
  "--replace-registry-host": true, "--save-prefix": true, "--sbom-format": true, "--sbom-type": true,
  "--scope": true, "--scopes": true, "--packages-and-scopes-permission": true,
  "--orgs-permission": true, "--password": true, "--token-description": true,
  "--script-shell": true, "--searchexclude": true, "--searchlimit": true,
  "--searchopts": true, "--searchstaleness": true, "--shell": true, "--tag": true,
  "--tag-version-prefix": true, "--umask": true, "--user-agent": true, "--userconfig": true,
  "--viewer": true, "--which": true, "--workspace": true, "-w": true,
  "--reg": true, "-reg": true, "--enjoy-by": true, "-enjoy-by": true,
};

/** 패키지 매니저가 도구 이름 앞에 두는 실행 하위 명령(`pnpm dlx wrangler`, `bun x wrangler`). */
const PACKAGE_MANAGER_EXEC_LEADERS: StringLookup = {
  dlx: true,
  exec: true,
  run: true,
  "run-script": true,
  x: true,
};

interface ShortQueryOptions {
  /** 뒤따르는 SQL을 값으로 받는 짧은 옵션 글자. */
  query: string;
  /** 값을 받지 않는 짧은 옵션 글자. 묶음(`-Atc`)을 앞에서부터 풀 때 건너뛴다. */
  withoutValue: string;
  /** 값을 받는 다른 옵션 글자(`-d db`, `-U user`). */
  withValue: string;
  /** 값이 같은 낱말에만 붙는 옵션 글자(mysql `-p<password>`). 뒤 글자는 옵션이 아니라 값이다. */
  attachedOnly: string;
}

const PSQL_SHORT_OPTIONS: ShortQueryOptions = {
  query: "c",
  withoutValue: "AabeEHlnqsStVwWxXz01?",
  withValue: "dfFhLopPRTUv",
  attachedOnly: "",
};

const MYSQL_SHORT_OPTIONS: ShortQueryOptions = {
  query: "e",
  withoutValue: "AaBbCcEfHIiLnNoqrstTUvVwWXj?",
  withValue: "DhPuSO",
  attachedOnly: "p",
};

const REASONS = {
  gitFinalize:
    "자동 staging·commit·push와 ref 갱신은 저장소 잠금과 경로·ancestry 검증을 수행하는 git_finalize 도구로만 실행하세요.",
  gitIntegrate:
    "세션 저장소의 rebase·merge·pull은 정책상 차단됩니다. worktree 브랜치를 대상 브랜치 위로 옮겨 게시하려면 git_integrate를, 앞선 원격을 따라가기만 하려면 `git pull --ff-only`·`git merge --ff-only`를 쓰세요. git_integrate가 충돌로 멈췄으면 파일을 고친 뒤 git_integrate continue(포기는 abort)를 부르세요.",
  gitReset:
    "작업 내용을 파괴할 수 있는 git reset --hard 명령은 정책상 차단됩니다.",
  gitClean:
    "디렉터리를 강제 정리하는 git clean 명령은 정책상 차단됩니다.",
  gitDelete:
    "브랜치·태그를 강제로 삭제하거나 원격 ref를 삭제하는 명령은 정책상 차단됩니다.",
  gitDiscard:
    "작업 트리나 stash의 변경을 되돌릴 수 없게 버리는 git checkout·restore·switch·stash·worktree 명령은 정책상 차단됩니다. " +
    "변경을 남기려면 먼저 commit하거나 git stash push로 보관하세요.",
  broadRemove:
    "현재 작업 트리나 루트 경로를 광범위하게 삭제하는 명령은 정책상 차단됩니다.",
  database:
    "실제 데이터베이스 클라이언트로 DROP/TRUNCATE를 실행하는 명령은 정책상 차단됩니다.",
  deploy:
    "배포·게시·릴리스 작업을 실행하는 명령은 정책상 차단됩니다.",
  linuxGitOnWindowsDrive:
    "이 저장소는 Windows 드라이브(/mnt/<드라이브>)에 있어 하네스·앱·git_finalize가 Windows git.exe로 다룹니다. " +
    "Linux git을 섞어 쓰면 index의 파일 정보가 서로 맞지 않아 추적 파일 전체를 다시 확인하고 index를 다시 씁니다. " +
    "큰 저장소에서는 수 분이 걸려 시간 제한에 끊기고 index.lock이 남습니다(--no-optional-locks로도 git diff의 갱신은 막히지 않습니다). " +
    "같은 명령을 git.exe로 실행하세요. 예: cd <저장소 안 폴더> && git.exe status. -C에는 \"$(wslpath -w <경로>)\"로 바꾼 경로를 넘깁니다.",
} as const;

function isRedirectionToken(value: string): boolean {
  return /^(?:(?:\d+)?(?:<|>|<<|>>|<<<|<>|>&|<&|>\|)|&>|&>>)$/.test(value);
}

function stripRedirections(tokens: ShellToken[]): ShellToken[] {
  const executable: ShellToken[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    if (!isRedirectionToken(tokens[index].value)) {
      executable.push(tokens[index]);
      continue;
    }
    if (index + 1 < tokens.length && !isRedirectionToken(tokens[index + 1].value)) {
      index += 1;
    }
  }
  return executable;
}

interface Substitution {
  inner: string;
  /** 치환이 끝난 다음 위치. */
  end: number;
}

function readBacktickSubstitution(text: string, start: number): Substitution {
  let inner = "";
  let index = start + 1;
  while (index < text.length) {
    const character = text[index];
    if (character === "\\" && index + 1 < text.length && /[`\\$]/.test(text[index + 1])) {
      inner += text[index + 1];
      index += 2;
      continue;
    }
    if (character === "`") return { inner, end: index + 1 };
    inner += character;
    index += 1;
  }
  return { inner, end: text.length };
}

function skipDoubleQuoted(text: string, start: number): number {
  let index = start;
  while (index < text.length) {
    const character = text[index];
    if (character === "\\") index += 2;
    else if (character === '"') return index + 1;
    else if (character === "$" && text[index + 1] === "(") index = readCommandSubstitution(text, index).end;
    else if (character === "`") index = readBacktickSubstitution(text, index).end;
    else index += 1;
  }
  return text.length;
}

/** `text[start]`가 `$`이고 다음이 `(`일 때 짝이 맞는 `)`까지 읽는다. 따옴표·이스케이프·중첩 치환을 따라간다. */
function readCommandSubstitution(text: string, start: number): Substitution {
  let depth = 1;
  let index = start + 2;
  while (index < text.length) {
    const character = text[index];
    if (character === "\\") {
      index += 2;
      continue;
    }
    if (character === "'") {
      const close = text.indexOf("'", index + 1);
      index = close < 0 ? text.length : close + 1;
      continue;
    }
    if (character === '"') {
      index = skipDoubleQuoted(text, index + 1);
      continue;
    }
    if (character === "`") {
      index = readBacktickSubstitution(text, index).end;
      continue;
    }
    if (character === "(") depth += 1;
    else if (character === ")") {
      depth -= 1;
      if (depth === 0) return { inner: text.slice(start + 2, index), end: index + 1 };
    }
    index += 1;
  }
  return { inner: text.slice(start + 2), end: text.length };
}

/** 따옴표 없는 heredoc 본문에서 셸이 실행하는 `$(…)`·백틱 치환만 꺼낸다. 본문의 따옴표는 그냥 글자다. */
function heredocExpansions(body: string): string[] {
  const scripts: string[] = [];
  let index = 0;
  while (index < body.length) {
    const character = body[index];
    if (character === "\\") {
      index += 2;
    } else if (character === "$" && body[index + 1] === "(") {
      const substitution = readCommandSubstitution(body, index);
      scripts.push(substitution.inner);
      index = substitution.end;
    } else if (character === "`") {
      const substitution = readBacktickSubstitution(body, index);
      scripts.push(substitution.inner);
      index = substitution.end;
    } else {
      index += 1;
    }
  }
  return scripts;
}

/**
 * heredoc 구분자 낱말을 읽는다. 따옴표(`'EOF'`·`"EOF"`·빈 `''`)나 역슬래시(`\EOF`, `E\OF`)가 한 글자라도 있으면 본문은
 * 확장 없이 그대로다. 구분자 값은 따옴표·역슬래시를 벗긴 글자이고, 빈 따옴표는 빈 구분자(빈 줄이 끝)다.
 */
function scanHeredocWord(command: string, start: number): { delimiter: string; quoted: boolean; end: number } {
  let index = start;
  let delimiter = "";
  let quoted = false;
  while (index < command.length) {
    const character = command[index];
    if (character === "'" || character === '"') {
      quoted = true;
      const close = command.indexOf(character, index + 1);
      const end = close < 0 ? command.length : close;
      delimiter += command.slice(index + 1, end);
      index = close < 0 ? command.length : close + 1;
      continue;
    }
    if (character === "\\" && index + 1 < command.length && command[index + 1] !== "\n") {
      quoted = true;
      delimiter += command[index + 1];
      index += 2;
      continue;
    }
    if (/[\s;&|<>()]/.test(character)) break;
    delimiter += character;
    index += 1;
  }
  return { delimiter, quoted, end: index };
}

/** `<<` 바로 뒤(`-`·공백 다음)의 구분자 낱말이 시작하는 위치와 `<<-` 여부. */
function heredocWordStart(command: string, start: number): { index: number; stripTabs: boolean } {
  let index = start;
  const stripTabs = command[index] === "-";
  if (stripTabs) index += 1;
  while (command[index] === " " || command[index] === "\t") index += 1;
  return { index, stripTabs };
}

/** `<<` 바로 뒤의 구분자 낱말을 읽는다. 낱말이 없으면 undefined. */
function readHeredocDelimiter(command: string, start: number): { heredoc: Heredoc; end: number } | undefined {
  const { index, stripTabs } = heredocWordStart(command, start);
  const word = scanHeredocWord(command, index);
  if (word.end === index) return undefined;
  return { heredoc: { delimiter: word.delimiter, quoted: word.quoted, stripTabs, body: "" }, end: word.end };
}

/** `position`(줄 시작)부터 대기 중인 heredoc 본문을 차례로 읽고 다음 위치를 돌려준다. 구분자 줄이 없으면 끝까지가 본문이다. */
function readHeredocBodies(command: string, position: number, pending: Heredoc[]): number {
  let index = position;
  for (const heredoc of pending) {
    const lines: string[] = [];
    while (index < command.length) {
      const lineEnd = command.indexOf("\n", index);
      const raw = command.slice(index, lineEnd < 0 ? command.length : lineEnd);
      index = lineEnd < 0 ? command.length : lineEnd + 1;
      const line = raw.replace(/\r$/, "");
      if ((heredoc.stripTabs ? line.replace(/^\t+/, "") : line) === heredoc.delimiter) break;
      lines.push(raw);
    }
    heredoc.body = lines.join("\n");
  }
  return index;
}

function tokenizeShell(command: string): TokenizedShell {
  const segments: ShellSegment[] = [];
  const loose: string[] = [];
  const looseHeredocs: Heredoc[] = [];
  let tokens: ShellToken[] = [];
  let substitutions: string[] = [];
  let heredocs: Heredoc[] = [];
  let pendingBodies: Heredoc[] = [];
  let value = "";
  let tokenStarted = false;
  let tokenQuoted = false;
  let quote: "'" | '"' | undefined;
  let separatorBefore: Separator | undefined;
  let groups: readonly number[] = [];
  let opened = 0;

  const endToken = (): void => {
    if (!tokenStarted) return;
    tokens.push({ value, quoted: tokenQuoted });
    value = "";
    tokenStarted = false;
    tokenQuoted = false;
  };

  const hereStrings = (): string[] => {
    const values: string[] = [];
    tokens.forEach((token, position) => {
      if (!token.quoted && /^\d*<<<$/.test(token.value) && tokens[position + 1]) {
        values.push(tokens[position + 1].value);
      }
    });
    return values;
  };

  const endSegment = (separator?: Separator): void => {
    endToken();
    let pushed = false;
    if (tokens.length > 0) {
      const executableTokens = stripRedirections(tokens);
      if (executableTokens.length > 0) {
        segments.push({
          tokens: executableTokens,
          separatorBefore,
          depth: groups.length,
          groups,
          substitutions,
          heredocs,
          hereStrings: hereStrings(),
        });
        pushed = true;
      }
    }
    if (!pushed) {
      loose.push(...substitutions);
      looseHeredocs.push(...heredocs);
    }
    tokens = [];
    substitutions = [];
    heredocs = [];
    if (separator !== undefined && (pushed || separatorBefore === undefined)) separatorBefore = separator;
  };

  /** 단어 안의 치환을 단어 값에 그대로 두고 본문만 따로 모은다. 읽은 마지막 위치를 돌려준다. */
  const takeSubstitution = (index: number): number => {
    const substitution =
      command[index] === "`" ? readBacktickSubstitution(command, index) : readCommandSubstitution(command, index);
    substitutions.push(substitution.inner);
    value += command.slice(index, substitution.end);
    tokenStarted = true;
    return substitution.end - 1;
  };

  for (let index = 0; index < command.length; index += 1) {
    const character = command[index];
    const next = command[index + 1];
    const afterNext = command[index + 2];

    if (
      character === "\\" &&
      (next === "\n" || (next === "\r" && afterNext === "\n")) &&
      quote !== "'"
    ) {
      index += next === "\r" ? 2 : 1;
      continue;
    }

    if (quote) {
      if (character === quote) {
        quote = undefined;
        tokenQuoted = true;
        continue;
      }

      if (
        quote === '"' &&
        character === "\\" &&
        next !== undefined &&
        (next === '"' || next === "\\" || next === "$" || next === "`")
      ) {
        value += next;
        tokenStarted = true;
        index += 1;
        continue;
      }

      if (quote === '"' && (character === "`" || (character === "$" && next === "("))) {
        index = takeSubstitution(index);
        continue;
      }

      value += character;
      tokenStarted = true;
      continue;
    }

    if (character === "'" || character === '"') {
      quote = character;
      tokenStarted = true;
      tokenQuoted = true;
      continue;
    }

    if (character === "`" || (character === "$" && next === "(")) {
      index = takeSubstitution(index);
      continue;
    }

    if (character === "\\" && next !== undefined) {
      if (/['";|&#\\()<>]/.test(next)) {
        value += next;
        tokenStarted = true;
        index += 1;
      } else if (next === "$" || next === "`") {
        value += character + next;
        tokenStarted = true;
        index += 1;
      } else {
        value += character;
        tokenStarted = true;
      }
      continue;
    }

    if (character === "#" && !tokenStarted) {
      while (index + 1 < command.length && command[index + 1] !== "\n") {
        index += 1;
      }
      continue;
    }
    if (character === "&" && next === ">") {
      endToken();
      let operator = "&>";
      index += 1;
      if (command[index + 1] === ">") {
        operator += ">";
        index += 1;
      }
      tokens.push({ value: operator, quoted: false });
      continue;
    }

    if (character === "<" || character === ">") {
      let descriptor = "";
      if (tokenStarted && !tokenQuoted && /^\d+$/.test(value)) {
        descriptor = value;
        value = "";
        tokenStarted = false;
        tokenQuoted = false;
      } else {
        endToken();
      }

      let operator = character;
      if (
        (character === ">" && (next === ">" || next === "|" || next === "&")) ||
        (character === "<" && (next === "<" || next === ">" || next === "&"))
      ) {
        operator += next;
        index += 1;
        if (operator === "<<" && command[index + 1] === "<") {
          operator += "<";
          index += 1;
        }
      }
      tokens.push({ value: `${descriptor}${operator}`, quoted: false });
      if (operator === "<<") {
        const delimiter = readHeredocDelimiter(command, index + 1);
        if (delimiter) {
          index = delimiter.end - 1;
          tokens.push({ value: delimiter.heredoc.delimiter, quoted: true });
          heredocs.push(delimiter.heredoc);
          pendingBodies.push(delimiter.heredoc);
        }
      }
      continue;
    }

    if (character === "(" || character === ")") {
      endSegment(";");
      groups = character === "(" ? [...groups, ++opened] : groups.slice(0, -1);
      continue;
    }


    if (character === "\n") {
      endSegment("\n");
      if (pendingBodies.length > 0) {
        index = readHeredocBodies(command, index + 1, pendingBodies) - 1;
        pendingBodies = [];
      }
      continue;
    }

    if (character === "\r") {
      continue;
    }

    if (/\s/.test(character)) {
      endToken();
      continue;
    }

    if (character === ";") {
      endSegment(";");
      continue;
    }

    if (character === "|" || character === "&") {
      if (next === character) {
        endSegment(character === "|" ? "||" : "&&");
        index += 1;
        continue;
      }

      endSegment(character === "|" ? "|" : "&");
      continue;
    }

    value += character;
    tokenStarted = true;
  }

  endSegment();
  for (const heredoc of looseHeredocs) {
    if (!heredoc.quoted) loose.push(...heredocExpansions(heredoc.body));
  }
  return { segments, loose };
}

function commandName(value: string): string {
  const normalized = value.replace(/\\/g, "/");
  const basename = normalized.slice(normalized.lastIndexOf("/") + 1).toLowerCase();
  return basename.replace(/\.(?:exe|cmd|bat)$/i, "");
}

function isEnvironmentAssignment(value: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/.test(value);
}

/** 래퍼 옵션과 위치 인자를 지난 감싼 명령의 위치. 감싼 명령을 실행하지 않는 도움말 호출이면 undefined다. */
function skipWrapperArguments(tokens: ShellToken[], start: number, spec: WrapperSpec): number | undefined {
  let index = start;
  while (index < tokens.length) {
    const value = tokens[index].value;
    if (value === "--") {
      index += 1;
      break;
    }
    if (spec.helpExits && (value === "--help" || value === "--version")) return undefined;
    if (!value.startsWith("-") || value === "-") break;
    const equalsIndex = value.indexOf("=");
    const option = equalsIndex >= 0 ? value.slice(0, equalsIndex) : value;
    index += equalsIndex < 0 && spec.optionsWithValue[option] ? 2 : 1;
  }
  index += spec.positionals;
  return spec.positionals > 0 && tokens[index]?.value === "--" ? index + 1 : index;
}

function resolveInvocation(tokens: ShellToken[]): Invocation | undefined {
  let index = 0;

  while (index < tokens.length) {
    const name = commandName(tokens[index].value);

    // 대입은 맨 앞뿐 아니라 `then`·`do`·`!`·`{`와 래퍼(`sudo A=1 git …`) 뒤에도 올 수 있다.
    if (INVOCATION_PREFIXES[tokens[index].value] || isEnvironmentAssignment(tokens[index].value)) {
      index += 1;
      continue;
    }

    if (name === "command") {
      const wrapperIndex = index;
      index += 1;
      while (index < tokens.length) {
        const option = tokens[index].value;
        if (option === "-v" || option === "-V") return { index: wrapperIndex, name };
        if (option === "-p" || option === "--") {
          index += 1;
          continue;
        }
        break;
      }
      continue;
    }

    if (name === "env") {
      index += 1;
      while (index < tokens.length) {
        const value = tokens[index].value;
        if (isEnvironmentAssignment(value)) {
          index += 1;
          continue;
        }
        if (ENV_OPTIONS_WITH_VALUE[value]) {
          index += 2;
          continue;
        }
        if (value.startsWith("-")) {
          index += 1;
          continue;
        }
        break;
      }
      continue;
    }

    const wrapper = Object.hasOwn(EXEC_WRAPPERS, name) ? EXEC_WRAPPERS[name] : undefined;
    if (wrapper) {
      const wrapperIndex = index;
      const wrapped = skipWrapperArguments(tokens, index + 1, wrapper);
      if (wrapped === undefined) return { index: wrapperIndex, name };
      index = wrapped;
      // `flock <lockfile> -c '<명령>'`은 감싼 명령이 따로 없고 문자열을 셸이 실행한다. 그 문자열은 호출한 쪽이 푼다.
      if (name === "flock" && /^(?:-c|--command)$/.test(tokens[index]?.value ?? "")) {
        return { index: wrapperIndex, name };
      }
      continue;
    }

    return { index, name };
  }

  return undefined;
}

function positionalArguments(
  args: string[],
  optionsWithValue: StringLookup = CLI_OPTIONS_WITH_VALUE,
): string[] {
  const positionals: string[] = [];
  let parseOptions = true;

  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];

    if (parseOptions && value === "--") {
      parseOptions = false;
      continue;
    }

    if (parseOptions && value.startsWith("-")) {
      const option = value.includes("=") ? value.slice(0, value.indexOf("=")) : value;
      if (!value.includes("=") && optionsWithValue[option]) index += 1;
      continue;
    }

    positionals.push(value);
  }

  return positionals;
}

/** git 하위 명령별로 짧은 옵션이 값을 받는 글자. 그 글자 뒤는 값이지 옵션 묶음이 아니다(`-enode_modules`, `-sSTABLE`). */
const GIT_SHORT_VALUE_OPTIONS: Readonly<Record<string, string>> = {
  branch: "u",
  checkout: "bBU",
  clean: "e",
  commit: "mFCct",
  push: "o",
  restore: "sU",
  switch: "cC",
  tag: "mFu",
};

/** git 하위 명령별로 `--name value`처럼 다음 낱말을 값으로 받는 긴 옵션(`--name=value`는 값이 붙어 있어 해당 없음). */
const GIT_LONG_VALUE_OPTIONS: Readonly<Record<string, readonly string[]>> = {
  add: ["--pathspec-from-file"],
  branch: ["--format", "--points-at", "--set-upstream-to", "--sort"],
  checkout: ["--conflict", "--inter-hunk-context", "--orphan", "--pathspec-from-file", "--unified"],
  clean: ["--exclude"],
  commit: [
    "--author", "--cleanup", "--date", "--file", "--fixup", "--message", "--pathspec-from-file",
    "--reedit-message", "--reuse-message", "--squash", "--template", "--trailer",
  ],
  push: ["--exec", "--push-option", "--receive-pack", "--repo"],
  restore: ["--conflict", "--inter-hunk-context", "--pathspec-from-file", "--source", "--unified"],
  rm: ["--pathspec-from-file"],
  switch: ["--conflict", "--create", "--force-create", "--orphan"],
  tag: ["--cleanup", "--file", "--format", "--local-user", "--message", "--points-at", "--sort"],
};

/**
 * 하위 명령 인자에서 옵션이 받는 값을 걷어 낸다. 값은 옵션처럼 보여도(`--exclude -n`, `-m --dry-run`, `-sSTABLE`의 `S`) 옵션이
 * 아니므로, 이 뒤의 `shortFlags`·`hasLongOption`이 값을 플래그로 읽지 못하게 한다. 값을 받는 짧은 옵션 글자 앞까지만 남기고,
 * `--` 뒤는 그대로 둔다. 긴 옵션은 git처럼 모호하지 않은 줄임말(`--exc`)도 같은 옵션으로 본다.
 */
function withoutOptionValues(subcommand: string, args: string[]): string[] {
  const shortValues = Object.hasOwn(GIT_SHORT_VALUE_OPTIONS, subcommand) ? GIT_SHORT_VALUE_OPTIONS[subcommand] : "";
  const longValues = Object.hasOwn(GIT_LONG_VALUE_OPTIONS, subcommand) ? GIT_LONG_VALUE_OPTIONS[subcommand] : [];
  const kept: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];
    if (value === "--") return [...kept, ...args.slice(index)];
    if (value.startsWith("--")) {
      kept.push(value);
      const takesNext =
        !value.includes("=") && longValues.some((name) => name === value || (value.length >= 4 && name.startsWith(value)));
      if (takesNext) index += 1;
      continue;
    }
    if (/^-[^-]/.test(value)) {
      const cut = [...value.slice(1)].findIndex((letter) => shortValues.includes(letter));
      if (cut < 0) {
        kept.push(value);
        continue;
      }
      if (cut > 0) kept.push(value.slice(0, cut + 1));
      if (cut === value.length - 2) index += 1;
      continue;
    }
    kept.push(value);
  }
  return kept;
}

function parseGitInvocation(tokens: ShellToken[], invocation: Invocation): GitInvocation | undefined {
  if (invocation.name !== "git") return undefined;

  const values = tokens.slice(invocation.index + 1).map((token) => token.value);
  let index = 0;

  while (index < values.length) {
    const value = values[index];
    if (value === "--") {
      index += 1;
      break;
    }
    if (!value.startsWith("-")) break;

    const equalsIndex = value.indexOf("=");
    const option = equalsIndex >= 0 ? value.slice(0, equalsIndex) : value;
    const hasAttachedShortValue =
      (value.startsWith("-c") || value.startsWith("-C")) && value.length > 2;

    if (
      equalsIndex < 0 &&
      !hasAttachedShortValue &&
      GIT_GLOBAL_OPTIONS_WITH_VALUE[option]
    ) {
      index += 2;
    } else {
      index += 1;
    }
  }

  if (index >= values.length) return undefined;
  const subcommand = values[index].toLowerCase();
  return {
    subcommand,
    args: withoutOptionValues(subcommand, values.slice(index + 1)),
    globalArgs: values.slice(0, index),
  };
}

// `~`는 단어 맨 앞이나 assignment 꼴의 `=`·`:` 뒤에서만 셸이 확장한다. 경로 중간의 literal
// `~`(8.3 짧은 이름 `RUNNER~1` 등)는 확장이 아니므로 저장소 판정으로 넘긴다.
// `%`는 bash에서 확장이 아니다. cmd는 `%NAME%` 짝(이름에 공백이 들어가도 된다), 배치 인자(`%1`, `%~dp0`, `%*`),
// FOR 변수(`%I`, `%%I`, `%_`)를 확장하므로 낱말 끝이 아닌 `%`는 모두 확장으로 본다. 낱말 끝에 홀로 선 `%`
// (wrangler 점진 배포 `<version>@100%`)만 글자 그대로다(2026-11-20 집 PC에서 CUELO 밖 배포가 이 때문에 막혔다).
function hasShellExpansion(value: string): boolean {
  return /[$`*?]|%(?!$)|(?:^|[=:])~/.test(value);
}

/**
 * 셸 확장이 없는 낱말은 그대로, `$NAME`·`${NAME}`(뒤에 `/…`만 올 수 있다)은 같은 명령에서 앞서 경로로 확정한 변수 값으로
 * 바꾼다. 그 밖의 확장(`~`, 모르는 변수, 글롭, 명령 치환)은 위치를 알 수 없어 undefined다.
 */
function expandPath(value: string, variables: ReadonlyMap<string, string> | undefined): string | undefined {
  if (!hasShellExpansion(value)) return value;
  const match = /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))(\/.*)?$/s.exec(value);
  const base = match ? variables?.get(match[1] ?? match[2]!) : undefined;
  const rest = match?.[3] ?? "";
  if (base === undefined || hasShellExpansion(rest)) return undefined;
  return base + rest;
}

/** 절대경로는 그대로, 상대경로는 `directory` 기준으로 푼다. 기준을 모르면 undefined다. */
function resolveFrom(directory: string | undefined, path: string): string | undefined {
  return isAbsolute(path) ? resolve(path) : directory === undefined ? undefined : resolve(directory, path);
}

/**
 * git이 실제로 여는 위치. `cwd`가 null이면(앞선 cd를 확정할 수 없음) 절대경로 `-C`·`--git-dir`만으로 정해질 때만
 * 값을 돌려주고, 그 밖에는 undefined다. undefined `cwd`는 현재 프로세스 위치(".")다.
 */
function gitTargetDirectory(
  git: GitInvocation,
  cwd: string | null | undefined,
  variables?: ReadonlyMap<string, string>,
): string | undefined {
  let directory = cwd === null ? undefined : resolve(cwd ?? ".");
  let gitDirectoryPath: string | undefined;

  for (let index = 0; index < git.globalArgs.length; index += 1) {
    const value = git.globalArgs[index];
    if (value === "--") break;

    if (value === "-C" || value === "--git-dir") {
      const raw = git.globalArgs[index + 1];
      const path = raw === undefined ? undefined : expandPath(raw, variables);
      if (path === undefined) return undefined;
      if (value === "-C") directory = resolveFrom(directory, path);
      else gitDirectoryPath = path;
      index += 1;
      continue;
    }

    if (value.startsWith("-C") && value.length > 2) {
      const path = expandPath(value.slice(2), variables);
      if (path === undefined) return undefined;
      directory = resolveFrom(directory, path);
      continue;
    }

    if (value.startsWith("--git-dir=")) {
      const path = expandPath(value.slice("--git-dir=".length), variables);
      if (path === undefined) return undefined;
      gitDirectoryPath = path;
      continue;
    }

    const equalsIndex = value.indexOf("=");
    const option = equalsIndex >= 0 ? value.slice(0, equalsIndex) : value;
    const hasAttachedShortValue =
      (value.startsWith("-c") || value.startsWith("-C")) && value.length > 2;
    if (
      equalsIndex < 0 &&
      !hasAttachedShortValue &&
      GIT_GLOBAL_OPTIONS_WITH_VALUE[option]
    ) {
      index += 1;
    }
  }

  if (gitDirectoryPath === undefined) return directory;
  if (isAbsolute(gitDirectoryPath)) return resolve(gitDirectoryPath);
  return directory === undefined ? undefined : resolve(directory, gitDirectoryPath);
}

function hasLongOption(
  args: string[],
  names: string[],
  minimumPrefixLength = 4,
): boolean {
  for (const value of args) {
    if (value === "--") return false;
    const normalized = value.toLowerCase();
    const equalsIndex = normalized.indexOf("=");
    const option = equalsIndex >= 0 ? normalized.slice(0, equalsIndex) : normalized;
    if (!option.startsWith("--")) continue;
    for (const name of names) {
      if (
        option === name ||
        (option.length >= minimumPrefixLength && name.startsWith(option))
      ) {
        return true;
      }
    }
  }
  return false;
}

function shortFlags(args: string[]): Set<string> {
  const flags = new Set<string>();
  for (const value of args) {
    if (value === "--") break;
    if (/^-[^-]/.test(value)) {
      for (const flag of value.slice(1)) flags.add(flag);
    }
  }
  return flags;
}

/** `git checkout .`·`git restore :/`처럼 작업 트리 전체를 가리키는 pathspec. */
function isWorktreeWidePathspec(value: string): boolean {
  return isBroadPath(value) || /^:(?:\/\*?|\(top\)[.*]?)$/i.test(value.trim());
}

/**
 * 작업 트리·stash의 변경을 되돌릴 수 없게 버리는 git 명령. 파일 하나를 지정한 복원, 브랜치 전환, `restore --staged`처럼
 * index만 바꾸는 명령, 새 stash 저장·적용은 막지 않는다. 버릴 작업 트리가 임시 루트 아래면(discardsTemporaryTree) 막지 않는다.
 */
function matchWorkDiscard(git: GitInvocation, context: SegmentContext | undefined): string | undefined {
  const flags = shortFlags(git.args);
  const force = flags.has("f") || hasLongOption(git.args, ["--force"], 3);
  const action = git.args.find((value) => !value.startsWith("-"))?.toLowerCase();
  let discards: boolean;

  switch (git.subcommand) {
    case "checkout":
      discards = force || positionalArguments(git.args, {}).some(isWorktreeWidePathspec);
      break;
    case "switch":
      discards = force || hasLongOption(git.args, ["--discard-changes"], 4);
      break;
    case "restore": {
      const staged = flags.has("S") || hasLongOption(git.args, ["--staged"], 4);
      const worktree = flags.has("W") || hasLongOption(git.args, ["--worktree"], 4);
      const wide = positionalArguments(git.args, {}).some(isWorktreeWidePathspec);
      discards = wide && (worktree || !staged);
      break;
    }
    case "stash":
      // stash는 저장소 전체가 함께 쓰므로 어느 작업 트리에서 지워도 세션 저장소의 stash가 사라진다. 면제하지 않는다.
      return action === "clear" || action === "drop" ? REASONS.gitDiscard : undefined;
    case "worktree":
      discards = action === "remove" && force;
      break;
    default:
      return undefined;
  }
  return discards && !discardsTemporaryTree(git, context) ? REASONS.gitDiscard : undefined;
}

/**
 * 버리는 작업 트리가 임시 루트(/tmp·os.tmpdir()) 아래의 임시 작업공간인가. 2026-10-28 사용자 승인(가드 감사 오탐: /tmp scratch의
 * checkout -f, 같은 명령이 만든 /tmp worktree의 remove --force). `worktree remove`는 지울 경로를, 나머지는 git이 여는 위치를 본다.
 * GIT_DIR·GIT_WORK_TREE·`--git-dir`·`--work-tree`를 쓰면 위치가 작업 트리를 정하지 않으므로 면제하지 않는다.
 */
function discardsTemporaryTree(git: GitInvocation, context: SegmentContext | undefined): boolean {
  if (!context?.isTemporaryDirectory || context.locationOverridden) return false;
  if (git.globalArgs.some((value) => /^--(?:git-dir|work-tree)(?:=|$)/.test(value))) return false;
  let target: string | undefined;
  if (git.subcommand === "worktree") {
    const path = positionalArguments(git.args, {})[1];
    const expanded = path === undefined ? undefined : expandPath(path, context.variables);
    const base = gitTargetDirectory(git, context.cwd, context.variables);
    target = expanded === undefined ? undefined : resolveFrom(base, expanded);
  } else {
    target = gitTargetDirectory(git, context.cwd, context.variables);
  }
  if (!target || context.effects?.repositoryRedirect || withinAny(target, context.effects?.relinked ?? [])) return false;
  try {
    return context.isTemporaryDirectory(target);
  } catch {
    return false;
  }
}

/**
 * `git add -N`(`--intent-to-add`)는 나중에 더할 경로를 내용 없이 index에 적기만 한다. 내용을 stage하지 않으므로 막지 않는다.
 * 뒤의 `--no-intent-to-add`는 -N을 끄고 실제 내용을 stage하므로(git 2.x 실측) 어디에 있든 면제하지 않는다.
 */
function isIntentToAdd(git: GitInvocation): boolean {
  if (git.subcommand !== "add") return false;
  if (hasLongOption(git.args, ["--chmod", "--renormalize"], 5)) return false;
  if (hasLongOption(git.args, ["--no-intent-to-add"], 6)) return false;
  return shortFlags(git.args).has("N") || hasLongOption(git.args, ["--intent-to-add"], 8);
}

/**
 * 세션 저장소에서 막는 merge·pull·rebase인가. fast-forward만 하는 `merge --ff-only`·`pull --ff-only`(rebase 없이)와
 * 멈춘 merge를 되돌리는 `merge --abort`는 이력을 새로 만들지 않으므로 막지 않는다. 옵션은 축약 없이 정확한 이름만 본다.
 * 뒤에 온 `--ff`·`--no-ff`가 `--ff-only`를 덮으므로 함께 있으면 막는다.
 */
function integratesHistory(git: GitInvocation): boolean {
  if (git.subcommand === "rebase") return true;
  const exact = (names: string[]) => hasLongOption(git.args, names, Number.POSITIVE_INFINITY);
  if (git.subcommand === "merge" && exact(["--abort"])) return false;
  const fastForwardOnly = exact(["--ff-only"]) && !exact(["--ff", "--no-ff", "--no-ff-only"]);
  if (git.subcommand === "merge") return !fastForwardOnly;
  return !fastForwardOnly || exact(["--rebase"]) || shortFlags(git.args).has("r");
}

/**
 * 명령이 세션 저장소(같은 git common dir의 모든 작업 트리)를 가리키면 reason을 돌려준다. 판정할 수 없으면 막는다.
 * 어느 저장소에도 속하지 않음이 증명된 곳(아직 없는 mktemp 폴더, 같은 명령의 git init 대상)은 세션 저장소가 아니다.
 * push는 원격에 닿으므로, 같은 명령이 만든 worktree는 세션 저장소의 것이므로, 같은 명령이 링크·이동으로 바꾼 위치는
 * 실행 전 관측과 다를 수 있으므로, 위치가 저장소를 정하지 않으면 그 증명을 쓰지 않는다.
 */
function sessionRepositoryReason(git: GitInvocation, context: SegmentContext | undefined, reason: string): string | undefined {
  if (!context?.isSessionRepository) return reason;
  const targetDirectory = gitTargetDirectory(git, context.cwd, context.variables);
  if (!targetDirectory) return reason;
  try {
    if (!context.isSessionRepository(targetDirectory)) return undefined;
    const effects = context.effects;
    const provenOutside =
      git.subcommand !== "push" &&
      !withinAny(targetDirectory, effects?.addedWorktrees ?? []) &&
      !withinAny(targetDirectory, effects?.relinked ?? []) &&
      !effects?.repositoryRedirect &&
      !context.locationOverridden &&
      context.isOutsideRepository?.(targetDirectory) === true;
    return provenOutside ? undefined : reason;
  } catch {
    return reason;
  }
}

function matchGit(
  tokens: ShellToken[],
  invocation: Invocation,
  context?: SegmentContext,
): string | undefined {
  const git = parseGitInvocation(tokens, invocation);
  if (!git) return undefined;

  if (FINALIZER_OWNED_GIT_COMMANDS[git.subcommand]) {
    // 미리보기는 index·ref·원격을 바꾸지 않는다. commit의 `-n`은 `--no-verify`라 commit은 long option만 본다.
    const dryRun =
      (git.subcommand === "add" || git.subcommand === "commit" || git.subcommand === "push") &&
      (hasLongOption(git.args, ["--dry-run"]) ||
        (git.subcommand !== "commit" && shortFlags(git.args).has("n")));
    if (dryRun || isIntentToAdd(git)) return undefined;
    return sessionRepositoryReason(git, context, REASONS.gitFinalize);
  }

  if (INTEGRATOR_OWNED_GIT_COMMANDS[git.subcommand] && integratesHistory(git)) {
    return sessionRepositoryReason(git, context, REASONS.gitIntegrate);
  }

  if (git.subcommand === "reset" && hasLongOption(git.args, ["--hard"], 3)) {
    return REASONS.gitReset;
  }

  if (git.subcommand === "clean") {
    const flags = shortFlags(git.args);
    const force = flags.has("f") || hasLongOption(git.args, ["--force"], 3);
    // `-n`·`--dry-run`은 지울 목록만 보여 주므로 `-f`가 함께 있어도 아무것도 지우지 않는다.
    const dryRun = flags.has("n") || hasLongOption(git.args, ["--dry-run"], 3);
    if (force && !dryRun) return REASONS.gitClean;
  }

  const discardReason = matchWorkDiscard(git, context);
  if (discardReason) return discardReason;

  if (git.subcommand === "rm") {
    const flags = shortFlags(git.args);
    const paths = positionalArguments(git.args);
    const recursive = flags.has("r") || flags.has("R") || hasLongOption(git.args, ["--recursive"], 3);
    const force = flags.has("f") || hasLongOption(git.args, ["--force"], 3);
    if (recursive && force && paths.some(isBroadPath)) return REASONS.broadRemove;
  }


  if (git.subcommand === "branch") {
    const flags = shortFlags(git.args);
    const forcedShortDelete = flags.has("D") || (flags.has("d") && flags.has("f"));
    const forcedLongDelete =
      hasLongOption(git.args, ["--delete"], 3) && hasLongOption(git.args, ["--force"], 3);
    if (forcedShortDelete || forcedLongDelete) return REASONS.gitDelete;
  }

  if (git.subcommand === "tag") {
    const flags = shortFlags(git.args);
    if (flags.has("d") || hasLongOption(git.args, ["--delete"], 3)) return REASONS.gitDelete;
  }

  return undefined;
}

/**
 * WSL에서 하네스가 Windows `git.exe`로 다루는 저장소(`/mnt/<드라이브>`)를 Linux git으로 여는 호출을 막는다.
 * 두 git은 index에 적는 stat 정보가 달라, 번갈아 쓰면 바뀐 쪽이 추적 파일 전체를 다시 확인하고 index를 통째로 다시 쓴다.
 * 2026-10-12 SJF 저장소(추적 217,935개)에서 Linux `git --no-optional-locks diff`가 그 갱신 도중 bash 30초 제한에 끊겨
 * `index.lock`을 남겼다. `--no-optional-locks`는 diff의 index 갱신을 막지 못한다(git 2.43 재현).
 * `windowsShell`은 Windows PowerShell(`*.exe`) 안의 호출이라 그 안의 `git`이 이미 Windows git이라는 뜻이다.
 * 앞선 cd를 확정할 수 없어도(`cwd` null) 절대경로 `-C`·`--git-dir`이면 판정하고, 그 밖에 위치를 모르면 판정하지 않는다.
 */
function matchLinuxGitOnWindowsDrive(
  tokens: ShellToken[],
  invocation: Invocation,
  context: GuardContext | undefined,
  cwd: string | null | undefined,
  variables: ReadonlyMap<string, string>,
  windowsShell: boolean,
): string | undefined {
  if (windowsShell || !context?.usesWindowsGit) return undefined;
  // commandName은 `.exe`를 떼므로 원래 토큰으로 Windows git을 구분한다.
  if (/\.exe$/i.test(tokens[invocation.index].value)) return undefined;
  const git = parseGitInvocation(tokens, invocation);
  if (!git || REPOSITORY_FREE_GIT_COMMANDS[git.subcommand]) return undefined;
  const directory = gitTargetDirectory(git, cwd, variables);
  return directory !== undefined && context.usesWindowsGit(directory)
    ? REASONS.linuxGitOnWindowsDrive
    : undefined;
}

function isBroadPath(value: string): boolean {
  const spelled = value.trim().replace(/\\/g, "/");
  const home = homedir();
  // 홈 폴더의 절대경로는 `~`와 같다.
  const normalized = spelled === home || spelled.startsWith(`${home}/`) ? `~${spelled.slice(home.length)}` : spelled;
  const upper = normalized.toUpperCase();

  if (BROAD_PATHS[normalized] || (normalized !== "" && BROAD_RELATIVE_PATH.test(normalized))) return true;
  if (BROAD_ENVIRONMENT_PATHS[upper]) return true;

  if (/^[A-Za-z]:\/(?:\*|\.\*|\*\*)?$/.test(normalized)) return true;
  return /^\/\/[^/]+\/[^/]+\/?(?:\*)?$/.test(normalized);
}

function matchRm(args: string[]): string | undefined {
  let recursive = false;
  let force = false;
  const targets: string[] = [];
  let parseOptions = true;

  for (const value of args) {
    if (parseOptions && value === "--") {
      parseOptions = false;
      continue;
    }

    if (parseOptions && value.startsWith("--")) {
      const option = value.toLowerCase();
      if (option.length >= 3 && "--recursive".startsWith(option)) recursive = true;
      if (option.length >= 3 && "--force".startsWith(option)) force = true;
      continue;
    }

    if (parseOptions && /^-[^-]/.test(value)) {
      const flags = value.slice(1);
      if (flags.includes("r") || flags.includes("R")) recursive = true;
      if (flags.includes("f")) force = true;
      continue;
    }

    targets.push(value);
  }

  return recursive && force && targets.some(isBroadPath) ? REASONS.broadRemove : undefined;
}

function matchRemoveItem(args: string[]): string | undefined {
  let recursive = false;
  let force = false;
  const targets: string[] = [];

  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];
    const option = value.toLowerCase().replace(/:(?:\$?true)$/i, "");

    if (option === "/s") {
      recursive = true;
      continue;
    }
    if (option === "/q" || option === "/f") {
      force = true;
      continue;
    }

    if (
      option === "-r" ||
      (option.length >= 3 && "-recurse".startsWith(option))
    ) {
      recursive = true;
      continue;
    }
    if (option === "-fo" || (option.length >= 3 && "-force".startsWith(option))) {
      force = true;
      continue;
    }
    if (REMOVE_ITEM_PATH_OPTIONS[option]) {
      if (index + 1 < args.length) targets.push(args[(index += 1)]);
      continue;
    }
    if (REMOVE_ITEM_OPTIONS_WITH_VALUE[option]) {
      index += 1;
      continue;
    }
    if (!value.startsWith("-")) targets.push(value);
  }

  const broadTarget = targets.some((target) =>
    target
      .split(",")
      .map((part) => part.trim())
      .some(isBroadPath),
  );
  return recursive && force && broadTarget ? REASONS.broadRemove : undefined;
}

function stripSqlLiteralsAndComments(sql: string): string {
  let result = "";
  let state: "code" | "single" | "double" | "bracket" | "backtick" | "line" | "block" =
    "code";

  for (let index = 0; index < sql.length; index += 1) {
    const character = sql[index];
    const next = sql[index + 1];

    if (state === "line") {
      if (character === "\n") {
        result += "\n";
        state = "code";
      }
      continue;
    }

    if (state === "block") {
      if (character === "*" && next === "/") {
        result += " ";
        state = "code";
        index += 1;
      }
      continue;
    }

    if (state !== "code") {
      const closer = state === "single" ? "'" : state === "double" ? '"' : state === "bracket" ? "]" : "`";
      if (character === closer) {
        if ((state === "single" || state === "double") && next === closer) {
          index += 1;
        } else {
          result += " ";
          state = "code";
        }
      }
      continue;
    }

    if (character === "-" && next === "-") {
      state = "line";
      index += 1;
      continue;
    }
    if (character === "/" && next === "*") {
      state = "block";
      index += 1;
      continue;
    }
    if (character === "'") state = "single";
    else if (character === '"') state = "double";
    else if (character === "[") state = "bracket";
    else if (character === "`") state = "backtick";
    else result += character;
  }

  return result;
}

function containsDestructiveSql(sql: string): boolean {
  const executableSql = stripSqlLiteralsAndComments(sql);
  return /(?:^|[;\r\n])\s*(?:drop|truncate)\b/i.test(executableSql);
}

function queryOptionValues(
  args: string[],
  shortOptions: string[],
  longOptions: string[],
): string[] {
  const queries: string[] = [];
  const normalizedShort = shortOptions.map((option) => option.toLowerCase());
  const normalizedLong = longOptions.map((option) => option.toLowerCase());

  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];
    const lower = value.toLowerCase();

    if (normalizedShort.includes(lower) || normalizedLong.includes(lower)) {
      if (index + 1 < args.length) queries.push(args[(index += 1)]);
      continue;
    }

    const long = normalizedLong.find((option) => lower.startsWith(`${option}=`));
    if (long) {
      queries.push(value.slice(long.length + 1));
      continue;
    }

    const short = normalizedShort.find(
      (option) => lower.startsWith(option) && value.length > option.length,
    );
    if (short) queries.push(value.slice(short.length));
  }

  return queries;
}

/**
 * 짧은 옵션 묶음(`psql -Atc`, `mysql -Nse`, `-1c"…"`)을 앞에서부터 풀어 SQL을 받는 옵션의 값을 모은다. 값을 받는 다른
 * 옵션을 만나면 그 묶음의 해석을 멈추고, 값이 따로 떨어져 있으면 그 값은 건너뛴다. 글자 구분은 대소문자를 지킨다.
 */
function shortOptionQueries(args: string[], options: ShortQueryOptions): string[] {
  const queries: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];
    if (!/^-[^-]/.test(value)) continue;
    for (let position = 1; position < value.length; position += 1) {
      const flag = value[position];
      if (options.withoutValue.includes(flag)) continue;
      const attached = value.slice(position + 1);
      if (options.query.includes(flag)) {
        if (attached) queries.push(attached);
        else if (index + 1 < args.length) queries.push(args[(index += 1)]);
      } else if (options.withValue.includes(flag) && !attached) {
        index += 1;
      }
      break;
    }
  }
  return queries;
}

function directDatabaseQueries(name: string, args: string[]): string[] {
  if (name === "sqlcmd") return queryOptionValues(args, ["-q"], []);
  if (name === "psql") {
    return [...shortOptionQueries(args, PSQL_SHORT_OPTIONS), ...queryOptionValues(args, [], ["--command"])];
  }
  if (name === "mysql" || name === "mariadb") {
    return [...shortOptionQueries(args, MYSQL_SHORT_OPTIONS), ...queryOptionValues(args, [], ["--execute"])];
  }
  if (name === "invoke-sqlcmd") {
    return queryOptionValues(args, [], ["-query"]);
  }
  if (name === "sqlite3" || name === "duckdb") {
    const commandQueries = queryOptionValues(args, ["-cmd"], []);
    const positionals = positionalArguments(args, SQLITE_OPTIONS_WITH_VALUE);
    return positionals.length > 1
      ? [...commandQueries, positionals.slice(1).join(" ")]
      : commandQueries;
  }
  return [];
}

/** 세그먼트의 stdin으로 들어가는 heredoc 본문과 here-string 값. */
function stdinTexts(segment: ShellSegment): string[] {
  return [...segment.heredocs.map((heredoc) => heredoc.body), ...segment.hereStrings];
}

const PRINTF_ESCAPES: Readonly<Record<string, string>> = {
  n: "\n",
  t: "\t",
  r: "\r",
  "\\": "\\",
  '"': '"',
  "'": "'",
  a: "\x07",
  b: "\b",
  f: "\f",
  v: "\v",
  e: "\x1b",
  E: "\x1b",
};

/** 서식 문자열의 이스케이프(`\NNN`은 1~3자리 8진수, `\c`는 글자 그대로). 그룹: 1 단순, 2 `\x`, 3 `\u`, 4 `\U`, 5 8진수. */
const PRINTF_FORMAT_ESCAPE =
  /\\(?:([ntrabfveE\\"'])|x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|U([0-9a-fA-F]{1,8})|([0-7]{1,3}))/y;
/** `%b` 인자의 이스케이프(`\0NNN`, `\c`는 이후 출력 전체를 끊는다). 그룹 6이 `\c`다. */
const PRINTF_ARGUMENT_ESCAPE =
  /\\(?:([ntrabfveE\\"'])|x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|U([0-9a-fA-F]{1,8})|(0[0-7]{0,3}|[1-7][0-7]{0,2})|(c))/y;
/** `%` 변환 명세. 그룹: 1 `%%`, 2 플래그, 3 너비, 4 정밀도, 5 변환 글자(`hh`·`l` 등 길이 수식자는 무시). */
const PRINTF_SPEC = /%(?:(%)|([-+ #0]*)(\*|\d+)?(?:\.(\*|\d*))?(?:hh|h|ll|l|L|j|z|t)?([A-Za-z]))/y;
/** 너비·정밀도 상한. 스캔이 거대한 문자열을 만들지 못하게 한다. */
const PRINTF_MAX_WIDTH = 1024;

interface PrintfEscape {
  text: string;
  length: number;
  stop: boolean;
}

/** `text[index]`의 역슬래시 이스케이프를 읽는다. 알 수 없는 이스케이프(서식의 `\c`·`\q`)는 undefined라 글자 그대로 둔다. */
function readPrintfEscape(text: string, index: number, pattern: RegExp): PrintfEscape | undefined {
  pattern.lastIndex = index;
  const match = pattern.exec(text);
  if (!match) return undefined;
  const [whole, simple, hex, unicode, longUnicode, octal, cut] = match;
  if (cut !== undefined) return { text: "", length: whole.length, stop: true };
  let value: string;
  if (simple !== undefined) value = PRINTF_ESCAPES[simple];
  else if (hex !== undefined) value = String.fromCharCode(Number.parseInt(hex, 16));
  else if (octal !== undefined) value = String.fromCharCode(Number.parseInt(octal, 8) & 0xff);
  else {
    const code = Number.parseInt(unicode ?? longUnicode ?? "0", 16);
    value = code <= 0x10ffff ? String.fromCodePoint(code) : "\ufffd";
  }
  return { text: value, length: whole.length, stop: false };
}

/** `%b` 인자를 푼다. `\c`를 만나면 거기까지만 돌려주고 `stop`으로 이후 출력 전체를 끊는다. */
function expandPrintfArgument(value: string): { text: string; stop: boolean } {
  let text = "";
  let index = 0;
  while (index < value.length) {
    const escape = value[index] === "\\" ? readPrintfEscape(value, index, PRINTF_ARGUMENT_ESCAPE) : undefined;
    if (!escape) {
      text += value[index];
      index += 1;
      continue;
    }
    text += escape.text;
    if (escape.stop) return { text, stop: true };
    index += escape.length;
  }
  return { text, stop: false };
}

/** `%d` 류의 정수 인자. `'A`는 글자 코드, 앞의 숫자만 읽고 못 읽으면 0(printf는 오류를 내지만 0을 출력한다). */
function parsePrintfInteger(raw: string | undefined): bigint {
  const text = raw ?? "";
  const character = /^['"](.)/su.exec(text);
  if (character) return BigInt(character[1].codePointAt(0) ?? 0);
  const number = /^[-+]?(?:0[xX][0-9a-fA-F]+|0[0-7]*|[1-9][0-9]*)/.exec(text);
  if (!number) return BigInt(0);
  const negative = number[0].startsWith("-");
  const digits = number[0].replace(/^[-+]/, "");
  const magnitude = BigInt(/^0[0-7]+$/.test(digits) ? `0o${digits.slice(1)}` : digits);
  return negative ? -magnitude : magnitude;
}

interface PrintfConversion {
  text: string;
  numeric: boolean;
  stop: boolean;
}

/** 변환 글자 하나를 값에 적용한다(너비 채움은 호출자). 모르는 변환 글자는 undefined(printf는 오류로 멈춘다). */
function convertPrintfValue(
  letter: string,
  raw: string | undefined,
  flags: string,
  precision: number | undefined,
): PrintfConversion | undefined {
  const limit = (text: string): string => (precision === undefined ? text : Array.from(text).slice(0, precision).join(""));
  const sign = (negative: boolean): string => (negative ? "-" : flags.includes("+") ? "+" : flags.includes(" ") ? " " : "");
  if (letter === "s") return { text: limit(raw ?? ""), numeric: false, stop: false };
  if (letter === "c") return { text: Array.from(raw ?? "")[0] ?? "\0", numeric: false, stop: false };
  if (letter === "q") {
    const quoted = raw === undefined || raw === "" ? "''" : raw.replace(/[^A-Za-z0-9_@%+=:,./-]/g, "\\$&");
    return { text: limit(quoted), numeric: false, stop: false };
  }
  if (letter === "b") {
    const expanded = expandPrintfArgument(raw ?? "");
    return { text: limit(expanded.text), numeric: false, stop: expanded.stop };
  }
  if ("diuoxX".includes(letter)) {
    const value = parsePrintfInteger(raw);
    const signed = letter === "d" || letter === "i";
    const magnitude = signed ? (value < 0 ? -value : value) : BigInt.asUintN(64, value);
    const base = letter === "o" ? 8 : letter === "x" || letter === "X" ? 16 : 10;
    let digits = magnitude.toString(base);
    if (letter === "X") digits = digits.toUpperCase();
    if (precision === 0 && magnitude === BigInt(0)) digits = "";
    if (precision !== undefined) digits = digits.padStart(Math.min(precision, PRINTF_MAX_WIDTH), "0");
    let prefix = "";
    if (flags.includes("#") && magnitude !== BigInt(0)) prefix = base === 16 ? (letter === "X" ? "0X" : "0x") : "";
    if (flags.includes("#") && base === 8 && !digits.startsWith("0")) digits = `0${digits}`;
    return { text: (signed ? sign(value < 0) : "") + prefix + digits, numeric: true, stop: false };
  }
  if ("eEfFgGaA".includes(letter)) {
    // 부동소수 변환은 숫자·부호·`.`·`e`만 만들어 명령 글자를 이룰 수 없다. 값은 근사로 쓴다.
    const parsed = Number.parseFloat(raw ?? "");
    const value = Number.isFinite(parsed) ? parsed : 0;
    const places = Math.min(precision ?? 6, 100);
    const lower = letter.toLowerCase();
    let body: string;
    if (lower === "f") body = Math.abs(value).toFixed(places);
    else if (lower === "e") body = Math.abs(value).toExponential(places).replace(/e([+-])(\d)$/, "e$10$2");
    else if (lower === "g") body = String(Number(Math.abs(value).toPrecision(precision === 0 ? 1 : Math.max(1, places))));
    else body = `0x${Math.abs(value).toString(16)}p+0`;
    if (letter !== lower) body = body.toUpperCase();
    return { text: sign(value < 0) + body, numeric: true, stop: false };
  }
  return undefined;
}

/**
 * 리터럴 인자만으로 정해지는 `printf`의 출력. 서식을 읽으며 `%s %b %c %q %d %i %u %o %x %X`와 부동소수 변환을 값으로 채우고,
 * 플래그·너비·정밀도(`%.3s`, `%-5s`, `%*s`, `%.*s`)를 적용하며, 값이 남으면 서식을 되풀이한다(변환 없는 서식은 한 번).
 * `%b`의 `\c`는 이후 출력을 모두 끊고, 변환 글자가 없거나 모르는 명세는 printf처럼 거기서 멈춘다. `printf -v`는 출력이 없다.
 * 변수·치환으로 만든 서식·값은 정적으로 알 수 없어 글자 그대로 쓴다.
 */
function printfOutput(args: string[]): string {
  const start = args[0] === "--" ? 1 : 0;
  if (args[start] === "-v") return "";
  const [format = "", ...values] = args.slice(start);
  let output = "";
  let used = 0;
  let stopped = false;

  const render = (): void => {
    let index = 0;
    while (index < format.length && !stopped) {
      const character = format[index];
      if (character === "\\") {
        const escape = readPrintfEscape(format, index, PRINTF_FORMAT_ESCAPE);
        output += escape?.text ?? "\\";
        index += escape?.length ?? 1;
        continue;
      }
      if (character !== "%") {
        output += character;
        index += 1;
        continue;
      }

      PRINTF_SPEC.lastIndex = index;
      const spec = PRINTF_SPEC.exec(format);
      if (!spec) {
        stopped = true;
        return;
      }
      index += spec[0].length;
      if (spec[1] !== undefined) {
        output += "%";
        continue;
      }

      const flags = spec[2];
      let width = spec[3] === "*" ? Number(parsePrintfInteger(values[used++])) : Number(spec[3] ?? 0);
      let precision: number | undefined;
      if (spec[4] === "*") precision = Number(parsePrintfInteger(values[used++]));
      else if (spec[4] !== undefined) precision = Number(spec[4] || 0);
      if (precision !== undefined && precision < 0) precision = undefined;
      const left = flags.includes("-") || width < 0;
      width = Math.min(Math.abs(width), PRINTF_MAX_WIDTH);

      const converted = convertPrintfValue(spec[5], values[used++], flags, precision === undefined ? undefined : Math.min(precision, PRINTF_MAX_WIDTH));
      if (!converted) {
        stopped = true;
        return;
      }
      let { text } = converted;
      const padding = Math.max(0, width - Array.from(text).length);
      if (left) text += " ".repeat(padding);
      else if (flags.includes("0") && converted.numeric && !(precision !== undefined && "diuoxX".includes(spec[5]))) {
        const lead = /^[-+ ]?(?:0[xX])?/.exec(text)?.[0] ?? "";
        text = lead + "0".repeat(padding) + text.slice(lead.length);
      } else text = " ".repeat(padding) + text;
      output += text;
      if (converted.stop) stopped = true;
    }
  };

  let before = used;
  render();
  while (!stopped && used > before && used < values.length) {
    before = used;
    render();
  }
  return output;
}

function pipelineText(segment: ShellSegment | undefined): string | undefined {
  if (!segment || segment.tokens.length === 0) return undefined;
  const invocation = resolveInvocation(segment.tokens);
  if (!invocation) return undefined;

  if (segment.tokens.length === 1 && segment.tokens[0].quoted) {
    return segment.tokens[0].value;
  }

  const args = segment.tokens.slice(invocation.index + 1).map((token) => token.value);
  if (invocation.name === "echo" || invocation.name === "write-output") {
    return args.filter((value) => value !== "-n").join(" ");
  }
  if (invocation.name === "printf") return printfOutput(args);
  if (invocation.name === "cat" && positionalArguments(args).length === 0) {
    const stdin = stdinTexts(segment);
    return stdin.length > 0 ? stdin.join("\n") : undefined;
  }
  return undefined;
}

function matchDatabase(
  segment: ShellSegment,
  invocation: Invocation,
  previousSegment: ShellSegment | undefined,
): string | undefined {
  if (!DB_CLIENTS[invocation.name]) return undefined;

  const args = segment.tokens.slice(invocation.index + 1).map((token) => token.value);
  const queries = directDatabaseQueries(invocation.name, args);
  if (queries.some(containsDestructiveSql)) return REASONS.database;
  if (stdinTexts(segment).some(containsDestructiveSql)) return REASONS.database;

  if (segment.separatorBefore === "|") {
    const pipedText = pipelineText(previousSegment);
    if (pipedText && containsDestructiveSql(pipedText)) return REASONS.database;
  }

  return undefined;
}

function isDeployScriptName(value: string): boolean {
  const normalized = value.replace(/\\/g, "/").toLowerCase();
  const basename = normalized.slice(normalized.lastIndexOf("/") + 1);
  if (basename === "deploy" || basename === "release" || basename === "deploy-live") return true;
  return /^(?:deploy|release)(?:[-_](?:canary|live|preview|prod|production|staging))?\.(?:bat|cmd|cjs|js|mjs|ps1|py|sh|ts)$/.test(
    basename,
  );
}

function isDeployScriptLabel(value: string): boolean {
  return /^(?:pre|post)?(?:deploy|release)(?:$|[:_-])/i.test(value);
}

function isWranglerName(value: string): boolean {
  return commandName(value).replace(/@[^/]*$/, "") === "wrangler";
}

/**
 * 패키지 러너·매니저 인자에서 `wrangler` 도구 이름 뒤의 인자를 돌려준다(`@version`·`dlx`·`exec`·`x` 허용). `relocated`는
 * 도구 이름 앞에 다른 폴더·프로젝트를 고르는 옵션(`pnpm -C`, `yarn --cwd`, `npm --prefix` 등)이 있었다는 뜻이다.
 */
function argumentsAfterWrangler(args: string[], leaders: StringLookup): { rest: string[]; relocated: boolean } | undefined {
  let index = 0;
  let leaderSeen = false;
  let relocated = false;
  while (index < args.length) {
    const value = args[index];
    if (value === "--") {
      index += 1;
    } else if (value.startsWith("-")) {
      const option = value.includes("=") ? value.slice(0, value.indexOf("=")) : value;
      if (CLI_OPTIONS_WITH_VALUE[option]) relocated = true;
      index += !value.includes("=") && PACKAGE_RUNNER_OPTIONS_WITH_VALUE[value] ? 2 : 1;
    } else if (isWranglerName(value)) {
      return { rest: args.slice(index + 1), relocated };
    } else if (!leaderSeen && leaders[value.toLowerCase()]) {
      leaderSeen = true;
      index += 1;
    } else {
      return undefined;
    }
  }
  return undefined;
}

/** `wrangler` 뒤 위치 인자(옵션 값 제외)가 배포 하위 명령인지. */
function isWranglerDeploy(args: string[]): boolean {
  const [first, second] = positionalArguments(args, WRANGLER_OPTIONS_WITH_VALUE).map((value) => value.toLowerCase());
  if (first === "deploy" || first === "publish") return true;
  if (first === "versions" || first === "triggers") return second === "deploy";
  return first === "pages" && (second === "deploy" || second === "publish");
}

/** 배포를 막지 않는 wrangler 하위 명령: CUELO 밖 프로젝트의 `deploy`·`versions deploy`(2026-11-04 사용자 결정). */
function isUnlockableWranglerDeploy(args: string[]): boolean {
  const [first, second] = positionalArguments(args, WRANGLER_OPTIONS_WITH_VALUE).map((value) => value.toLowerCase());
  return first === "deploy" || (first === "versions" && second === "deploy");
}

/**
 * wrangler 배포가 읽는 위치(작업 폴더, `--cwd`, `-c`·`--config` 설정 파일, 그 밖의 모든 인자 값)가 전부 CUELO 소스·설치본
 * 밖임이 증명되는가. 작업 폴더와 설정 파일은 지금 있어야 하고, 위치를 모르거나(셸 확장, 앞선 `;` 뒤의 cd) 같은 명령이
 * 링크·이동으로 바꾼 곳이면 증명하지 못한 것이다. 경로가 아닌 낱말(`prod`)은 작업 폴더 아래로 풀려 그대로 밖이다.
 */
function wranglerOutsideCuelo(args: string[], context: SegmentContext | undefined): boolean {
  const check = context?.isOutsideCuelo;
  const cwd = context?.cwd;
  if (!check || !cwd || context.locationOverridden) return false;
  let cwdArgument: string | undefined;
  let config: string | undefined;
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index]!;
    if (value === "--") continue;
    if (!value.startsWith("-")) {
      values.push(value);
      continue;
    }
    // `-c/path`·`-c=path`·`-eprod`처럼 붙여 쓴 짧은 옵션: 값을 받는 옵션이면 나누고(`=` 하나는 구분자), 모르는 묶음이면
    // 나머지도 값으로 검사한다.
    const attached = !value.startsWith("--") && value.length > 2;
    const equals = attached ? -1 : value.indexOf("=");
    const option = attached ? value.slice(0, 2) : equals > 0 ? value.slice(0, equals) : value;
    const takesValue = Boolean(WRANGLER_OPTIONS_WITH_VALUE[option]);
    const glued = attached ? value.slice(value[2] === "=" ? 3 : 2) : undefined;
    if (glued !== undefined && !takesValue) {
      values.push(glued);
      continue;
    }
    const optionValue = glued ?? (equals > 0 ? value.slice(equals + 1) : takesValue ? args[(index += 1)] : undefined);
    if (optionValue === undefined) {
      if (takesValue) return false;
      continue;
    }
    if (option === "--cwd") cwdArgument = optionValue;
    else if (option === "-c" || option === "--config") config = optionValue;
    else values.push(optionValue);
  }
  const at = (value: string, from: string): string | undefined => {
    const expanded = expandPath(value, context.variables);
    return expanded === undefined ? undefined : resolveFrom(from, expanded);
  };
  const root = cwdArgument === undefined ? resolve(cwd) : at(cwdArgument, cwd);
  if (!root) return false;
  // 원래 작업 폴더도 지금 있고 CUELO 밖이어야 한다(`--cwd`가 다른 곳을 가리켜도 셸은 여기서 돈다). `-c`가 없으면 wrangler가
  // 작업 폴더부터 위로 설정 파일을 찾으므로 그 탐색은 실제 경로를 아는 쪽(`project`)에 맡긴다.
  const targets: [string, WranglerPathUse][] = [[resolve(cwd), "directory"], [root, config === undefined ? "project" : "directory"]];
  if (config !== undefined) {
    const path = at(config, root);
    if (!path) return false;
    targets.push([path, "file"]);
  }
  for (const value of values) {
    const path = at(value, root);
    if (!path) return false;
    targets.push([path, "argument"]);
  }
  const relinked = context.effects?.relinked ?? [];
  // 위로 찾는 설정 파일 자리는 실행 전 관측뿐이라, 같은 명령이 무엇이든 링크·이동·복사하면 그 자리를 증명하지 못한다.
  if (config === undefined && relinked.length > 0) return false;
  try {
    return targets.every(([path, use]) => !withinAny(path, relinked) && check(path, use));
  } catch {
    return false;
  }
}

/**
 * 배포 스크립트(`./deploy.sh`, `bash ~/proj/deploy.sh`)와 셸 작업 폴더가 모두 지금 있고 CUELO 소스·설치본 밖임이 증명되는가.
 * 스크립트 내용은 읽지 않는다: CUELO 밖 개인 프로젝트의 배포는 지시받은 대로 한다(2026-11-05, 2026-12-25 사용자 결정).
 * 맨 앞 `~/`만 홈 폴더로 풀고, 그 밖의 셸 확장(앞서 대입한 변수 포함)·같은 명령이 링크·이동·복사한 곳은 증명하지 못한 것이다.
 * 직접 실행(`direct`)은 셸이 `/` 없는 이름을 PATH에서 찾으므로 `/`가 있는 경로만 본다. PowerShell·cmd 스크립트는 늘 막는다.
 */
function deployScriptOutsideCuelo(value: string, context: SegmentContext | undefined, direct: boolean): boolean {
  const check = context?.isOutsideCuelo;
  const cwd = context?.cwd;
  if (!check || !cwd || context.locationOverridden) return false;
  if (direct && !value.includes("/")) return false;
  if (/\.(?:ps1|bat|cmd)$/i.test(value)) return false;
  const home = /^~\//.test(value);
  const rest = home ? value.slice(2) : value;
  if (hasShellExpansion(rest)) return false;
  const script = resolveFrom(cwd, home ? `${homedir()}/${rest}` : rest);
  if (!script) return false;
  const relinked = context.effects?.relinked ?? [];
  try {
    return !withinAny(script, relinked) && check(resolve(cwd), "directory") && check(script, "file");
  } catch {
    return false;
  }
}

/**
 * 배포 스크립트를 부르는 러너(`npm run deploy`, `make release`)가 CUELO 소스·설치본 밖의 작업 폴더에서 도는가. `./deploy.sh`와
 * 같은 기준이다. `--` 앞에 옵션·경로·셸 확장이 있으면 다른 폴더를 고를 수 있어 증명하지 못한 것으로 본다.
 */
function deployRunnerOutsideCuelo(args: string[], context: SegmentContext | undefined): boolean {
  const check = context?.isOutsideCuelo;
  const cwd = context?.cwd;
  if (!check || !cwd || context.locationOverridden) return false;
  const end = args.indexOf("--");
  const own = end < 0 ? args : args.slice(0, end);
  if (own.some((value) => value.startsWith("-") || value.includes("/") || hasShellExpansion(value))) return false;
  const directory = resolve(cwd);
  try {
    return !withinAny(directory, context.effects?.relinked ?? []) && check(directory, "directory");
  } catch {
    return false;
  }
}

/** PowerShell 옵션(값을 받는 옵션 포함)을 지난 첫 위치 인자. `-Command`·`-File`에서 멈춘다(각각 따로 판정한다). */
function firstPowerShellPositional(args: string[]): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const option = args[index].toLowerCase();
    if (!option.startsWith("-")) return args[index];
    if (POWERSHELL_COMMAND_OPTIONS[option] || option === "-f" || option === "-file") return undefined;
    if (POWERSHELL_OPTIONS_WITH_VALUE[option]) index += 1;
  }
  return undefined;
}

function matchDeployment(tokens: ShellToken[], invocation: Invocation, context: SegmentContext | undefined): string | undefined {
  const args = tokens.slice(invocation.index + 1).map((token) => token.value);
  const positionals = positionalArguments(args);

  if (invocation.name === "wrangler" && isWranglerDeploy(args)) {
    return isUnlockableWranglerDeploy(args) && wranglerOutsideCuelo(args, context) ? undefined : REASONS.deploy;
  }

  if (PACKAGE_EXECUTORS[invocation.name] || PACKAGE_MANAGERS[invocation.name]) {
    const afterTool = argumentsAfterWrangler(args, PACKAGE_EXECUTORS[invocation.name] ? {} : PACKAGE_MANAGER_EXEC_LEADERS);
    if (afterTool && isWranglerDeploy(afterTool.rest)) {
      const outside =
        !afterTool.relocated && isUnlockableWranglerDeploy(afterTool.rest) && wranglerOutsideCuelo(afterTool.rest, context);
      return outside ? undefined : REASONS.deploy;
    }
  }

  if (PACKAGE_MANAGERS[invocation.name]) {
    const action = positionals[0]?.toLowerCase();
    if (action === "publish" || (action === "npm" && positionals[1]?.toLowerCase() === "publish")) {
      return REASONS.deploy;
    }

    const script = action === "run" || action === "run-script" ? positionals[1] : invocation.name === "yarn" ? action : undefined;
    if (script && isDeployScriptLabel(script)) {
      return deployRunnerOutsideCuelo(args, context) ? undefined : REASONS.deploy;
    }
  }

  const action = positionals[0]?.toLowerCase();
  if (
    ((invocation.name === "cargo" ||
      invocation.name === "deno" ||
      invocation.name === "poetry" ||
      invocation.name === "uv") &&
      action === "publish") ||
    (invocation.name === "twine" && action === "upload") ||
    (invocation.name === "gem" && action === "push") ||
    (invocation.name === "dotnet" &&
      action === "nuget" &&
      positionals[1]?.toLowerCase() === "push")
  ) {
    return REASONS.deploy;
  }

  if (invocation.name === "gh" && action === "release") {
    const releaseAction = positionals[1]?.toLowerCase();
    if (releaseAction && GH_RELEASE_MUTATIONS[releaseAction]) return REASONS.deploy;
  }

  if (DEPLOY_TARGET_RUNNERS[invocation.name] && positionals.some(isDeployScriptLabel)) {
    return deployRunnerOutsideCuelo(args, context) ? undefined : REASONS.deploy;
  }

  if (isDeployScriptName(tokens[invocation.index].value)) {
    return deployScriptOutsideCuelo(tokens[invocation.index].value, context, true) ? undefined : REASONS.deploy;
  }

  if (SCRIPT_INTERPRETERS[invocation.name]) {
    if (positionals[0] && isDeployScriptName(positionals[0])) {
      return deployScriptOutsideCuelo(positionals[0], context, false) ? undefined : REASONS.deploy;
    }
  }

  if (invocation.name === "powershell" || invocation.name === "pwsh") {
    const fileIndex = args.findIndex((value) => {
      const option = value.toLowerCase();
      return option === "-f" || option === "-file";
    });
    if (fileIndex >= 0 && args[fileIndex + 1] && isDeployScriptName(args[fileIndex + 1])) {
      return REASONS.deploy;
    }
    // `pwsh Tools/x/deploy-live.ps1`: 옵션을 지난 첫 위치 인자는 실행할 스크립트다.
    const script = firstPowerShellPositional(args);
    if (script && isDeployScriptName(script)) return REASONS.deploy;
  }

  return undefined;
}

/** `powershell -Command`의 명령 문자열. */
function powerShellCommand(args: string[]): string | undefined {
  const commandIndex = args.findIndex(
    (value) => Boolean(POWERSHELL_COMMAND_OPTIONS[value.toLowerCase()]),
  );
  if (commandIndex < 0 || commandIndex + 1 >= args.length) return undefined;
  return args.slice(commandIndex + 1).join(" ");
}

/**
 * `bash -lc '…'`·`bash -o pipefail -c '…'`처럼 옵션을 지난 첫 위치 인자를 명령 문자열로 쓰는 셸의 인자 해석.
 * `-c`가 없고 스크립트 파일도 없으면(또는 `-s`·`-`) 셸은 stdin을 읽는다.
 */
function parseShellArguments(args: string[]): { commandString?: string; readsStdin: boolean } {
  let commandFlag = false;
  let stdinFlag = false;
  let index = 0;
  for (; index < args.length; index += 1) {
    const value = args[index];
    if (value === "--") {
      index += 1;
      break;
    }
    if (value.length < 2 || !/^[-+]/.test(value)) break;
    if (value === "--rcfile" || value === "--init-file") {
      index += 1;
      continue;
    }
    if (/^-[A-Za-z]+$/.test(value)) {
      if (value.includes("c")) commandFlag = true;
      if (value.includes("s")) stdinFlag = true;
    }
    if (/^[-+][A-Za-z]*[oO]$/.test(value)) index += 1;
  }
  const rest = args.slice(index);
  if (commandFlag) return { commandString: rest[0], readsStdin: false };
  return { readsStdin: stdinFlag || rest.length === 0 || rest[0] === "-" };
}

/** `su -c '…'`·`script -qc '…'`·`flock <lock> -c '…'`의 명령 문자열. */
function commandOptionValue(args: string[]): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];
    if (value.startsWith("--command=")) return value.slice("--command=".length);
    if (value === "--command" || /^-[A-Za-z]*c$/.test(value)) return args[index + 1];
  }
  return undefined;
}

/** `watch -n 5 <명령…>`은 이어 붙인 명령 전체를 `sh -c`로 실행한다. */
function watchCommand(args: string[]): string {
  let index = 0;
  while (index < args.length) {
    const value = args[index];
    if (value === "--") {
      index += 1;
      break;
    }
    if (!value.startsWith("-")) break;
    index += value === "-n" || value === "--interval" ? 2 : 1;
  }
  return args.slice(index).join(" ");
}

/**
 * 이 세그먼트가 문자열로 실행하게 만드는 하위 스크립트 전부. 명령 치환, 확장이 일어나는 heredoc 본문의 치환,
 * `bash -c '…'`·`eval`·`su -c`·`watch` 같은 리터럴 명령 문자열, stdin을 읽는 셸에 먹이는 heredoc·here-string·파이프 텍스트.
 * 변수·동적으로 만든 문자열(`bash -c "$cmd"`)은 정적으로 알 수 없으므로 본문 그대로 넘어가 아무것도 찾지 못한다.
 */
function nestedScripts(
  segment: ShellSegment,
  invocation: Invocation | undefined,
  previousSegment: ShellSegment | undefined,
): string[] {
  const scripts = [...segment.substitutions];
  for (const heredoc of segment.heredocs) {
    if (!heredoc.quoted) scripts.push(...heredocExpansions(heredoc.body));
  }
  if (!invocation) return scripts;

  const args = segment.tokens.slice(invocation.index + 1).map((token) => token.value);
  const { name } = invocation;
  if (name === "powershell" || name === "pwsh") {
    const command = powerShellCommand(args);
    if (command) scripts.push(command);
  } else if (SHELLS[name]) {
    const shell = parseShellArguments(args);
    if (shell.commandString !== undefined) {
      scripts.push(shell.commandString);
    } else if (shell.readsStdin) {
      scripts.push(...stdinTexts(segment));
      const piped = segment.separatorBefore === "|" ? pipelineText(previousSegment) : undefined;
      if (piped) scripts.push(piped);
    }
  } else if (name === "eval") {
    if (args.length > 0) scripts.push(args.join(" "));
  } else if (name === "watch") {
    const command = watchCommand(args);
    if (command) scripts.push(command);
  } else if (name === "su" || name === "script" || name === "flock") {
    const command = commandOptionValue(args);
    if (command !== undefined) scripts.push(command);
  } else if (name === "npx" || name === "npm") {
    let index = 0;
    if (name === "npm") {
      // Consume npm's global options before locating exec, never their values as subcommands.
      while (index < args.length && args[index].startsWith("-") && args[index] !== "--") {
        const value = args[index];
        const next = args[index + 1];
        const takesValue = NPM_OPTIONS_WITH_VALUE[value] || (value === "--color" && next === "always")
          || next === "true" || next === "false";
        index += !value.includes("=") && takesValue ? 2 : 1;
      }
      if (args[index] !== "exec" && args[index] !== "x") return scripts;
      index += 1;
    }
    for (; index < args.length; index += 1) {
      const value = args[index];
      // npx flags end at the package name or '--'; a tool's own '-c config' is not a shell string.
      if (value === "--" || !value.startsWith("-")) break;
      if (value === "-c" || value === "--call" || value.startsWith("--call=") || value.startsWith("-c=")) {
        const equals = value.indexOf("=");
        const command = equals >= 0 ? value.slice(equals + 1) : args[index + 1];
        if (command !== undefined) scripts.push(command);
        break;
      }
      const next = args[index + 1];
      const takesValue = NPM_OPTIONS_WITH_VALUE[value] || (name === "npx" && PACKAGE_RUNNER_OPTIONS_WITH_VALUE[value])
        || (value === "--color" && next === "always") || next === "true" || next === "false";
      if (!value.includes("=") && takesValue) index += 1;
    }
  }
  return scripts;
}

/**
 * 호출이 놓인 자리. `pipeline`은 `<스크립트 번호>.<파이프라인 번호>`이고 `|`로 이어진 호출끼리만 같다.
 * `depth`는 그 호출이 속한 세그먼트의 괄호 subshell 깊이(자기 스크립트 안에서, 맨 바깥은 0)다.
 */
type InvocationPlace = { pipeline: string; depth: number };

/** 그 호출이 도는 위치와 그때까지 대입한 변수로 경로 인자를 푼다. 명령의 글만으로 정할 수 없으면 undefined다. */
type PathResolver = (path: string) => string | undefined;

/** `a || b`의 b는 a가 성공하면 건너뛰고, 파이프·백그라운드의 원소는 subshell에서 돌아 뒤 세그먼트의 위치·변수를 바꾸지 못한다. */
function mayNotReachLater(segments: readonly ShellSegment[], index: number): boolean {
  const before = index > 0 ? segments[index]!.separatorBefore : undefined;
  const after = segments[index + 1]?.separatorBefore;
  return before === "||" || before === "|" || before === "&" || after === "|" || after === "&";
}

/**
 * 명령이 실제로 부르는 호출마다 부르는 낱말(따옴표를 벗긴 첫 낱말)과 인자를 넘긴다. 따옴표 안 언급·주석·heredoc 본문의
 * 글자는 호출이 아니고, 명령 치환·`bash -c '…'`·래퍼 뒤의 명령은 호출이다. `assigned`는 그 호출까지 같은 명령에서 `S=…`로 대입한 값이다.
 * `place`는 호출 자신의 자리이고(중첩 스크립트는 바깥과 다른 스크립트 번호), `outer`는 그 호출을 품은 맨 바깥 세그먼트의 자리다
 * (중첩되지 않은 호출은 `place`와 같다). `at`은 `cwd`에서 시작해 앞선 `cd`가 성공했다고 보고 푼다: 그 호출이 어디서 도는지
 * 찾는 데만 쓰고, 허용의 증명에는 matchBlockedCommandInternal의 엄격한 추적을 쓴다.
 */
function walkInvocations(
  command: string,
  onInvocation: (word: string, args: string[], assigned: readonly string[], place: InvocationPlace, outer: InvocationPlace, at: PathResolver) => void,
  cwd?: string,
): void {
  const assigned: string[] = [];
  let variables: ReadonlyMap<string, string> = new Map([["HOME", homedir()]]);
  let visits = 0;
  const visit = (text: string, depth: number, outer: InvocationPlace | undefined, start: string | undefined): void => {
    const { loose, segments } = tokenizeShell(text);
    const visitId = visits++;
    let group = 0;
    const descend = (script: string, enclosing: InvocationPlace | undefined, directory: string | undefined): void => {
      if (depth < MAX_NESTING) visit(script, depth + 1, enclosing, directory);
    };
    loose.forEach((script) => descend(script, outer, start));
    // 열린 괄호마다 지금 위치. 새로 열린 괄호는 바깥 위치에서 시작하고, 읽을 수 없는 `cd` 뒤로는 undefined다.
    const directories = [start];
    let open: readonly number[] = [];
    segments.forEach((segment, index) => {
      if (index > 0 && segment.separatorBefore !== "|") group += 1;
      for (const token of segment.tokens) {
        if (!isEnvironmentAssignment(token.value)) break;
        assigned.push(token.value.slice(token.value.indexOf("=") + 1));
      }
      const changed = segment.groups.findIndex((id, level) => id !== open[level]);
      open = segment.groups;
      directories.length = Math.min(directories.length, (changed < 0 ? segment.depth : changed) + 1);
      while (directories.length <= segment.depth) directories.push(directories.at(-1));
      const here = directories[segment.depth];
      const known = variables;
      const expand = (path: string) => expandPath(path.replace(/^~(?=\/|$)/, () => "$HOME"), known);
      const at: PathResolver = (path) => {
        const expanded = expand(path);
        return expanded === undefined ? undefined : resolveFrom(here, expanded);
      };
      const place = { pipeline: `${visitId}.${group}`, depth: segment.depth };
      const invocation = resolveInvocation(segment.tokens);
      nestedScripts(segment, invocation, segments[index - 1]).forEach((script) => descend(script, outer ?? place, here));
      const lost = mayNotReachLater(segments, index);
      if (!invocation || ASSIGNING_BUILTINS[invocation.name]) {
        for (const { value } of segment.tokens) {
          if (!isEnvironmentAssignment(value)) continue;
          const name = /^\w+/.exec(value)![0];
          // `D+=…`·`D[0]=…`는 앞 값에 기대므로 모르는 값이다.
          const path = lost || value[name.length] !== "=" ? undefined : expand(value.slice(name.length + 1));
          const next = new Map(variables);
          if (path === undefined) next.delete(name);
          else next.set(name, path);
          variables = next;
        }
      }
      if (!invocation) return;
      const values = segment.tokens.map((token) => token.value);
      const args = values.slice(invocation.index + 1);
      onInvocation(values[invocation.index]!, args, assigned, place, outer ?? place, at);
      if (invocation.name === "cd" || invocation.name === "pushd" || invocation.name === "popd") {
        const target = args.find((value) => value !== "-L" && value !== "-P" && value !== "--") ?? (invocation.name === "cd" ? "~" : "-");
        directories[segment.depth] = lost || invocation.name === "popd" || target === "-" ? undefined : at(target);
      }
    });
  };
  visit(command, 0, undefined, cwd);
}

type CommandLine = { word: string; args: string[]; pipeline: string; depth: number; outer: InvocationPlace; at: PathResolver };

/**
 * 명령이 실제로 부르는 호출마다 부르는 낱말과 인자, 실행 순서대로. 부르는 낱말이 `"$R"`처럼 변수면, 같은 명령에서 앞서 대입한 값마다
 * 같은 인자로 부른 호출 후보를 함께 돌려준다. 빌드·검사·재시작·정리 명령을 인자까지 보고 알아보는 데 쓴다.
 * `pipeline`과 `depth`는 호출 자신의 자리, `outer`는 그것을 품은 맨 바깥 세그먼트의 자리, `at`은 `cwd`에서 시작해 그 호출이 보는
 * 경로를 푸는 함수다({@link walkInvocations}).
 */
export function invokedCommandLines(command: string, cwd?: string): CommandLine[] {
  const lines: CommandLine[] = [];
  walkInvocations(command, (word, args, assigned, place, outer, at) => {
    const line = { word, args, pipeline: place.pipeline, depth: place.depth, outer, at };
    lines.push(line);
    if (word.startsWith("$")) lines.push(...assigned.map((value) => ({ ...line, word: value })));
  }, cwd);
  return lines;
}

/** 따옴표 안의 글을 비운 명령. `&`나 `>` 같은 연산자가 실제로 쓰였는지 볼 때 쓴다. */
export function withoutQuoted(command: string): string {
  return command.replace(/'[^']*'|"(?:[^"\\]|\\[\s\S])*"/g, "''");
}

const BACKGROUND_OPERATOR = /(?<![&>|<])&(?![&>])/;

/** Follow executable shell strings as in walkInvocations, not examples that happen to look like commands. */
export function hasBackgroundCommand(command: string, relevant: (script: string) => boolean, depth = 0): boolean {
  if (!BACKGROUND_OPERATOR.test(command) || (depth > 0 && !relevant(command))) return false;
  if (BACKGROUND_OPERATOR.test(withoutQuoted(command)) || depth >= MAX_NESTING) return true;
  const { segments, loose } = tokenizeShell(command);
  const nested = (script: string) => hasBackgroundCommand(script, relevant, depth + 1);
  return loose.some(nested) || segments.some((segment, index) => {
    const invocation = resolveInvocation(segment.tokens);
    // An assigned command can be run later via `bash -c "$cmd"`; its use cannot be resolved statically.
    for (const { value } of segment.tokens) {
      if (!isEnvironmentAssignment(value)) break;
      if (nested(value.slice(value.indexOf("=") + 1))) return true;
    }
    return nestedScripts(segment, invocation, segments[index - 1]).some(nested);
  });
}

/** 같은 명령에서 `NAME=…`로 대입한 값 중 경로로 쓸 수 있는 것. 대입 시점의 위치(`cwd`)에 기대는 mktemp 결과만 미리 푼다. */
function assignedPath(
  value: string,
  variables: ReadonlyMap<string, string>,
  cwd: string | null | undefined,
  temporaryRoot: string,
): string | undefined {
  const substitution = /^\$\(([\s\S]*)\)$/.exec(value) ?? /^`([\s\S]*)`$/.exec(value);
  if (substitution) return mktempPath(substitution[1]!, variables, cwd, temporaryRoot);
  return expandPath(value, variables);
}

/**
 * `$(mktemp …)`가 만드는 경로(GNU mktemp): 템플릿이 없거나 `-p`·`--tmpdir`·`-t`가 있으면 그 폴더(없으면 임시 루트) 아래,
 * 템플릿만 있으면 현재 위치 기준이다. mktemp 하나가 아니거나 폴더를 정할 수 없으면 undefined다.
 */
function mktempPath(
  inner: string,
  variables: ReadonlyMap<string, string>,
  cwd: string | null | undefined,
  temporaryRoot: string,
): string | undefined {
  const { segments } = tokenizeShell(inner);
  if (segments.length !== 1) return undefined;
  const tokens = segments[0]!.tokens;
  const invocation = resolveInvocation(tokens);
  if (invocation?.name !== "mktemp") return undefined;
  const args = tokens.slice(invocation.index + 1).map((token) => token.value);
  let directory: string | undefined;
  let inTemporaryDirectory = false;
  let template: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index]!;
    if (value === "-p") {
      directory = args[(index += 1)];
      if (directory === undefined) return undefined;
    } else if (value.startsWith("--tmpdir=")) directory = value.slice("--tmpdir=".length);
    else if (value === "--tmpdir" || value === "-t") inTemporaryDirectory = true;
    else if (value === "--suffix") index += 1;
    else if (value.startsWith("-")) {
      if (!value.startsWith("--") && value.includes("p")) return undefined;
    } else template ??= value;
  }
  const base = cwd === null ? undefined : resolve(cwd ?? ".");
  if (template !== undefined && directory === undefined && !inTemporaryDirectory) {
    const path = expandPath(template, variables);
    return path === undefined ? undefined : resolveFrom(base, path);
  }
  const folder = directory === undefined ? temporaryRoot : expandPath(directory, variables);
  const resolvedFolder = folder === undefined ? undefined : resolveFrom(base, folder);
  return resolvedFolder === undefined ? undefined : resolve(resolvedFolder, template ?? "tmp.XXXXXXXXXX");
}

/** `git worktree add <path>`가 만드는 worktree 경로. worktree add가 아니면 undefined, 경로를 정할 수 없으면 ""(어디든)다. */
function addedWorktreePath(tokens: ShellToken[], invocation: Invocation, context: SegmentContext | undefined): string | undefined {
  const git = parseGitInvocation(tokens, invocation);
  if (git?.subcommand !== "worktree") return undefined;
  const [action, path] = positionalArguments(git.args, { "-b": true, "-B": true, "--reason": true });
  if (action?.toLowerCase() !== "add") return undefined;
  const expanded = path === undefined ? undefined : expandPath(path, context?.variables);
  const base = context ? gitTargetDirectory(git, context.cwd, context.variables) : undefined;
  return (expanded === undefined ? undefined : resolveFrom(base, expanded)) ?? "";
}

const RELINKING_COMMANDS: StringLookup = { ln: true, mv: true, cp: true, rsync: true };

/**
 * `ln`·`mv`·`cp`·`rsync`가 만들거나 바꿀 수 있는 위치. 목적지만 고르지 않고 옵션이 아닌 인자를 모두 바뀐 위치로 본다(그 자체와
 * 그 아래). 값을 받는 GNU 옵션 `-S`/`--suffix`(값은 경로가 아니다)와 `-t`/`--target-directory`(값은 목적지)는 줄인 긴 이름까지
 * 따로 읽는다. rsync는 값 받는 옵션이 많아 옵션 아닌 인자를 모두 넣는다. 피연산자가 하나인 `ln <원본>`은 현재 폴더에 원본의
 * 이름으로 링크를 만들므로 `cwd/basename`도 넣는다. 이 명령이 아니면 빈 목록, 위치를 정할 수 없으면 ""(어디든)를 넣는다.
 */
function relinkedPaths(
  tokens: ShellToken[],
  invocation: Invocation,
  cwd: string | null | undefined,
  variables: ReadonlyMap<string, string>,
): string[] {
  if (!RELINKING_COMMANDS[invocation.name]) return [];
  const gnu = invocation.name !== "rsync";
  const longTakes = (option: string, name: string) => option.length >= 4 && name.startsWith(option);
  const operands: string[] = [];
  const targets: string[] = [];
  const inlineValues: string[] = [];
  const args = tokens.slice(invocation.index + 1).map((token) => token.value);
  let optionsEnded = false;
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index]!;
    if (optionsEnded || value === "-" || !value.startsWith("-")) {
      operands.push(value);
    } else if (value === "--") {
      optionsEnded = true;
    } else if (value.startsWith("--")) {
      const equals = value.indexOf("=");
      const option = equals > 0 ? value.slice(0, equals) : value;
      const inline = equals > 0 ? value.slice(equals + 1) : undefined;
      if (gnu && longTakes(option, "--target-directory")) {
        const directory = inline ?? args[(index += 1)];
        if (directory === undefined) return [""];
        targets.push(directory);
      } else if (gnu && longTakes(option, "--suffix")) {
        if (inline === undefined) index += 1;
      } else if (inline !== undefined) {
        // `--backup=none` 같은 다른 옵션의 값: 경로일 수 있어 넣지만 명시한 목적지는 아니다(R4-OAI-1).
        inlineValues.push(inline);
      }
    } else if (gnu) {
      // 짧은 옵션 묶음: S·t 뒤의 글자는 그 값이고, 끝에 오면 다음 인자가 값이다.
      const cluster = value.slice(1);
      const at = cluster.search(/[St]/);
      if (at >= 0) {
        const glued = cluster.slice(at + 1);
        const taken = glued || args[(index += 1)];
        if (taken === undefined) return [""];
        if (cluster[at] === "t") targets.push(taken);
      }
    }
  }
  if (operands.length + targets.length === 0) return [""];
  const paths: string[] = [];
  for (const value of [...operands, ...targets, ...inlineValues]) {
    const expanded = expandPath(value, variables);
    if (expanded === undefined) return [""];
    paths.push(resolveFrom(cwd ?? undefined, expanded) ?? "");
  }
  if (invocation.name === "ln" && targets.length === 0 && operands.length === 1) {
    const name = basename(expandPath(operands[0]!, variables) ?? "");
    paths.push(name ? (resolveFrom(cwd ?? undefined, name) ?? "") : "");
  }
  return paths;
}

/** `export`·`readonly`·`declare`·`local`·`typeset`의 `NAME=…` 인자도 이후 세그먼트가 보는 대입이다. */
const ASSIGNING_BUILTINS: StringLookup = { export: true, readonly: true, declare: true, local: true, typeset: true };

function matchBlockedCommandInternal(
  command: string,
  depth: number,
  context: SegmentContext | undefined,
  windowsShell: boolean,
  effects: CommandEffects,
): string | undefined {
  const tokenized = tokenizeShell(command);
  const segments = tokenized.segments;
  // 하위 셸(`bash -c '…'`)은 export하지 않은 변수를 보지 못하므로 확정한 변수 값을 넘기지 않는다(모르는 위치로 보고 막는다).
  // 바꾼 위치(effects)와 GIT_DIR·GIT_WORK_TREE 덮어쓰기는 하위 셸에도 그대로 이어진다.
  const descend = (script: string, scriptContext: SegmentContext | undefined, shell: boolean): string | undefined =>
    depth < MAX_NESTING
      ? matchWithUnescape(script, depth + 1, scriptContext && { ...scriptContext, variables: undefined }, shell, effects)
      : undefined;
  for (const script of tokenized.loose) {
    const reason = descend(script, context, windowsShell);
    if (reason) return reason;
  }
  // `cd <리터럴 경로>` 뒤 `&&`로만 이어진 호출은 그 경로에서 돈다. `;`·`||`·`|`·`&`·줄바꿈으로 이어지면 cd가 실패해도
  // 다음 호출이 돌 수 있어 위치를 모르는 것(null)으로 보고 finalizer 소유 git을 막는다. 괄호 subshell의 cd는 닫히면
  // 사라진다. GIT_DIR·GIT_WORK_TREE를 쓰는 명령(바깥 명령이 쓴 경우 포함)은 위치가 저장소를 정하지 않으므로 cd를 따라가지 않는다.
  const locationOverridden = Boolean(context?.locationOverridden) || /\bGIT_(?:DIR|WORK_TREE)\b/.test(command);
  const followCd = !locationOverridden;
  const cwds: (string | null | undefined)[] = [context?.cwd];
  const moved: boolean[] = [false];
  // 경로로 확정한 변수(`T=$(mktemp -d)`, `P="$T/x"`, `D=/tmp/x`). subshell 안 대입은 닫히면 사라진다(cwds와 같은 규칙).
  const scopes: Map<string, string>[] = [new Map(context?.variables)];
  // `a && T=…`처럼 앞 명령이 성공해야 도는 대입. 같은 `&&` 사슬 안에서는 대입이 건너뛰어지면 뒤도 건너뛰지만, 사슬이
  // `;`·`||`·줄바꿈으로 끊기면 대입 여부를 모르므로 그 변수를 모르는 값으로 돌린다(cwd의 moved와 같은 규칙).
  const pending: Set<string>[] = [new Set()];
  const temporaryRoot = context?.temporaryRoot ?? "/tmp";

  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    for (let level = cwds.length; level <= segment.depth; level += 1) {
      cwds[level] = cwds[level - 1];
      moved[level] = moved[level - 1];
      scopes[level] = new Map(scopes[level - 1]);
      pending[level] = new Set(pending[level - 1]);
    }
    cwds.length = moved.length = scopes.length = pending.length = segment.depth + 1;
    const scope = scopes[segment.depth]!;
    const conditional = pending[segment.depth]!;
    const separator = index > 0 ? segment.separatorBefore : undefined;
    if (separator !== undefined && separator !== "&&") {
      if (moved[segment.depth]) cwds[segment.depth] = null;
      for (const name of conditional) scope.delete(name);
      conditional.clear();
    }
    const unreliable = mayNotReachLater(segments, index);

    const invocation = resolveInvocation(segment.tokens);
    const segmentCwd = cwds[segment.depth];
    const gitContext: SegmentContext | undefined =
      segmentCwd === null
        ? undefined
        : context && { ...context, cwd: segmentCwd, variables: scope, effects, locationOverridden };
    const assignments = !invocation
      ? segment.tokens.map((token) => token.value)
      : ASSIGNING_BUILTINS[invocation.name]
        ? segment.tokens.slice(invocation.index + 1).map((token) => token.value)
        : [];
    // `then D=…`·`do export D=…`는 돌지 않을 수 있고 `sudo D=…`는 셸 변수를 바꾸지 않으므로 그 변수는 모르는 값이 된다.
    const first = segment.tokens[0]!.value;
    const prefixed = invocation ? INVOCATION_PREFIXES[first] === true && first !== "{" : !isEnvironmentAssignment(first);
    for (const value of assignments) {
      if (!isEnvironmentAssignment(value)) continue;
      // `D+=…`·`D[0]=…`는 앞 값에 기대므로 D를 모르는 값으로 돌린다.
      const name = /^\w+/.exec(value)![0];
      const path = unreliable || prefixed || value[name.length] !== "=" ? undefined : assignedPath(value.slice(name.length + 1), scope, segmentCwd, temporaryRoot);
      if (path === undefined) {
        scope.delete(name);
        conditional.delete(name);
      } else {
        scope.set(name, path);
        if (separator === "&&") conditional.add(name);
        else conditional.delete(name);
      }
    }
    const nestedWindowsShell =
      windowsShell ||
      Boolean(
        invocation &&
          (invocation.name === "powershell" || invocation.name === "pwsh") &&
          /\.exe$/i.test(segment.tokens[invocation.index].value),
      );
    for (const script of nestedScripts(segment, invocation, segments[index - 1])) {
      const reason = descend(script, gitContext, nestedWindowsShell);
      if (reason) return reason;
    }
    if (!invocation) continue;

    if (invocation.name === "cd" || invocation.name === "pushd" || invocation.name === "popd") {
      const targets = segment.tokens
        .slice(invocation.index + 1)
        .map((token) => token.value)
        .filter((value) => value !== "-L" && value !== "-P" && value !== "--");
      const from = cwds[segment.depth];
      const target = targets[0] === undefined ? undefined : expandPath(targets[0], scope);
      const literal =
        followCd &&
        !unreliable &&
        invocation.name === "cd" &&
        targets.length === 1 &&
        targets[0] !== "-" &&
        target !== undefined;
      cwds[segment.depth] =
        !literal || target === undefined
          ? null
          : from === null
            ? isAbsolute(target) ? resolve(target) : null
            : resolve(from ?? ".", target);
      moved[segment.depth] = true;
      continue;
    }

    const gitReason = matchGit(segment.tokens, invocation, gitContext);
    if (gitReason) return gitReason;
    const worktree = addedWorktreePath(segment.tokens, invocation, gitContext);
    if (worktree !== undefined) effects.addedWorktrees.push(worktree);
    effects.relinked.push(...relinkedPaths(segment.tokens, invocation, segmentCwd, scope));
    const linuxGitReason = matchLinuxGitOnWindowsDrive(segment.tokens, invocation, context, segmentCwd, scope, windowsShell);
    if (linuxGitReason) return linuxGitReason;

    const args = segment.tokens.slice(invocation.index + 1).map((token) => token.value);
    if (invocation.name === "rm") {
      const reason = matchRm(args);
      if (reason) return reason;
    }
    if (
      invocation.name === "remove-item" ||
      invocation.name === "del" ||
      invocation.name === "erase" ||
      invocation.name === "rd" ||
      invocation.name === "ri" ||
      invocation.name === "rm" ||
      invocation.name === "rmdir"
    ) {
      const reason = matchRemoveItem(args);
      if (reason) return reason;
    }

    const databaseReason = matchDatabase(segment, invocation, segments[index - 1]);
    if (databaseReason) return databaseReason;

    const deployReason = matchDeployment(segment.tokens, invocation, gitContext);
    if (deployReason) return deployReason;
  }

  return undefined;
}

/**
 * 역슬래시를 POSIX처럼 벗긴다. 따옴표 밖의 `\x`만 벗기고(`g\it` → `git`), 작은따옴표·큰따옴표 안, 주석, heredoc 본문은 그대로
 * 둔다: 큰따옴표 안 `\"`를 벗기면 따옴표가 일찍 닫혀 grep 패턴의 `|`가 파이프로 읽힌다(2026-10-23 grep 오탐). 큰따옴표 안의 글과
 * heredoc 본문이 하위 셸 스크립트로 쓰이면 그 스크립트를 판정할 때 다시 벗긴다(matchWithUnescape). `\$`·`\``는 치환이 일어나지
 * 않게 막은 것이고, heredoc 구분자 낱말(`<<\EOF`, `<<E\OF`, `<<'E'OF`)의 `\`·따옴표는 본문을 확장 없이 두라는 표시라 벗기지 않는다.
 */
function unescapePosix(command: string): string {
  let result = "";
  let quote: "'" | '"' | undefined;
  let pending: Heredoc[] = [];
  for (let index = 0; index < command.length; index += 1) {
    const character = command[index]!;
    if (quote) {
      result += character;
      if (character === quote) quote = undefined;
      else if (quote === '"' && character === "\\" && index + 1 < command.length) result += command[(index += 1)];
      continue;
    }
    if (character === "\n" && pending.length > 0) {
      const end = readHeredocBodies(command, index + 1, pending);
      result += command.slice(index, end);
      index = end - 1;
      pending = [];
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      result += character;
      continue;
    }
    if (character === "#" && (index === 0 || /[\s;&|()]/.test(command[index - 1]!))) {
      const newline = command.indexOf("\n", index);
      const end = newline < 0 ? command.length : newline;
      result += command.slice(index, end);
      index = end - 1;
      continue;
    }
    if (character === "<" && command[index + 1] === "<" && command[index + 2] !== "<" && command[index - 1] !== "<") {
      const read = readHeredocDelimiter(command, index + 2);
      const wordEnd = read?.end ?? heredocWordStart(command, index + 2).index;
      if (read) pending.push(read.heredoc);
      result += command.slice(index, wordEnd);
      index = wordEnd - 1;
      continue;
    }
    // `\'`와 `\"`는 글자 그대로의 따옴표다. 역슬래시만 빼면 따옴표가 열려 `'awk '\''/start|release/'\'''`의 패턴이 명령으로 읽힌다.
    if (character === "\\" && (command[index + 1] === "'" || command[index + 1] === '"')) {
      result += character + command[(index += 1)];
      continue;
    }
    if (character === "\\" && index + 1 < command.length && !/[\r\n$`]/.test(command[index + 1]!)) {
      result += command[index + 1];
      index += 1;
      continue;
    }
    result += character;
  }
  return result;
}

/** 그대로 한 번, 역슬래시를 벗겨 한 번 판정한다. 하위 스크립트도 같은 두 판정을 거친다. */
function matchWithUnescape(
  command: string,
  depth: number,
  context: SegmentContext | undefined,
  windowsShell: boolean,
  effects: CommandEffects,
): string | undefined {
  const directReason = matchBlockedCommandInternal(command, depth, context, windowsShell, effects);
  if (directReason) return directReason;
  const posixUnescaped = unescapePosix(command);
  if (posixUnescaped === command) return undefined;
  // 첫 판정이 모은 바뀐 위치가 남아 있어 둘째 판정은 그만큼 보수적이다.
  return matchBlockedCommandInternal(posixUnescaped, depth, context, windowsShell, effects);
}

export function matchBlockedCommand(
  command: string,
  context?: GuardContext,
): string | undefined {
  // 역슬래시·따옴표로 낱말을 쪼갠 것(`.g\it`, `.g'i't`)도 셸이 붙이므로 뺀 글로도 본다.
  const plain = command.replace(/[\\'"]/g, "");
  return matchWithUnescape(command, 0, context, false, {
    addedWorktrees: [],
    relinked: [],
    repositoryRedirect: REPOSITORY_REDIRECT.test(command) || REPOSITORY_REDIRECT.test(plain),
  });
}
