import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

// Xenova/paraphrase-multilingual-MiniLM-L12-v2, 2c4055b12046f11709e9df2c122e59ffbdc2f900.
async function asset(dir: string, name: string, digest: string) {
  const bytes = await readFile(join(dir, name));
  if (createHash('sha256').update(bytes).digest('hex') !== digest) throw new Error('Invalid routing model asset');
  return bytes;
}

// SentencePiece unigram best path for the pinned vocabulary. Treat raw special tokens as plain text.
function tokenizer(bytes: Buffer) {
  const vocab: [string, number][] = JSON.parse(bytes.toString()).model.vocab;
  const pieces = new Map<string, number>();
  let longest = 0;
  for (let i = 4; i < vocab.length; i++) {
    const word = vocab[i][0];
    pieces.set(word, i);
    longest = Math.max(longest, word.length);
  }
  return (text: string) => {
    const ids = [0];
    for (const word of text.normalize('NFKC').trim().split(/\s+/u)) {
      const chars = Array.from('▁' + word);
      const scores = new Float64Array(chars.length + 1).fill(-Infinity);
      const from = new Int32Array(scores.length), token = new Int32Array(scores.length);
      scores[0] = 0;
      for (let i = 0; i < chars.length; i++) {
        let part = '';
        for (let j = i + 1; j <= chars.length && j <= i + longest; j++) {
          part += chars[j - 1];
          const id = pieces.get(part);
          if (id === undefined && j !== i + 1) continue;
          const score = scores[i] + (id === undefined ? -100 : vocab[id][1]);
          if (score > scores[j]) { scores[j] = score; from[j] = i; token[j] = id ?? 3; }
        }
      }
      const path = [];
      for (let i = chars.length; i; i = from[i]) path.push(token[i]);
      ids.push(...path.reverse());
      if (ids.length > 127) return null;
    }
    return [...ids, 2];
  };
}

const examples = {
  solo: [
    '이 오류가 왜 생기는지 설명해줘', '작은 버그 하나 고치고 테스트해줘', '문구와 오타만 바꿔줘', '파일 전체를 검색해서 개수를 집계해줘', '하나의 모듈에서 순서대로 수정해줘',
    'Explain why this error happens', 'Fix this small typo and run the test',
  ],
  owner: [
    '복잡한 동시성 버그의 원인을 추적하고 수정부터 검증까지 한 사람이 맡아줘',
    '여러 모듈에 걸친 설계 충돌을 분석하고 전체 구조를 재설계해서 회귀 테스트까지 끝내줘',
    '서로 얽힌 시스템 장애를 처음부터 끝까지 조사하고 복구 설계를 구현해줘',
    '데이터 저장 장애의 원인 분석과 복구 검증까지 한 담당자가 책임져줘',
    'Trace the root cause of this complex concurrency bug and own the fix through verification',
    'Analyze the design conflict across several modules, redesign the structure and finish the regression tests',
  ],
  parallel: [
    '서로 독립된 두 기능을 나눠서 동시에 구현하고 따로 검증해줘',
    '프론트엔드 화면과 백엔드 서비스를 각각 병렬 개발해줘',
    '의존 관계 없는 여러 모듈의 개선 작업을 분리해서 진행해줘',
    '독립적인 API의 성능 개선과 별개인 웹 화면 개편을 각각 개발해서 테스트해줘',
    'Implement two independent features separately and verify each one on its own',
    'Build the frontend screen and the backend service in parallel as separate tracks',
  ],
};

type Ort = typeof import('onnxruntime-node');

/** The installed CUELO tree this module belongs to, or undefined outside one. */
function appRoot(): string | undefined {
  const configured = process.env.CUELO_APP_DIR?.trim();
  if (configured) return configured;
  for (let dir = import.meta.dir; ; dir = dirname(dir)) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name?: unknown };
      if (pkg.name === 'cuelo') return dir;
    } catch {}
    if (dirname(dir) === dir) return undefined;
  }
}

function runtimeRoots(): string[] {
  const roots = [process.env.CUELO_DIR, appRoot(), '/data/cuelo/app', join(homedir(), 'cuelo-run')];
  return [...new Set(roots.map((root) => root?.trim()).filter((root): root is string => !!root))];
}

// Search the configured and installed CUELO trees first, then beside this module. Never from an
// arbitrary working directory: an untrusted checkout must not supply executable native code.
async function runtime(): Promise<Ort> {
  let lastError: unknown;
  for (const root of runtimeRoots()) {
    try { return require(Bun.resolveSync('onnxruntime-node', root)); } catch (error) { lastError = error; }
  }
  try { return await import('onnxruntime-node'); } catch (error) { lastError ??= error; }
  throw lastError ?? new Error('onnxruntime-node not found');
}

async function load(dir: string) {
  const ort = await runtime();
  const encode = tokenizer(await asset(dir, 'tokenizer.json', 'b60b6b43406a48bf3638526314f3d232d97058bc93472ff2de930d43686fa441'));
  const bytes = await asset(dir, 'model_quantized.onnx', '66fc00f5f29afcaff34092e1bdd20008ca3918265a82fb9695a551e510cc4ebc');
  const model = await ort.InferenceSession.create(bytes, { executionProviders: ['cpu'], intraOpNumThreads: 2, interOpNumThreads: 1 });
  async function embed(text: string) {
    const ids = encode(text);
    if (!ids) return null;
    const n = ids.length;
    const tensor = (data: BigInt64Array) => new ort.Tensor('int64', data, [1, n]);
    const result = await model.run({ input_ids: tensor(BigInt64Array.from(ids, BigInt)), attention_mask: tensor(new BigInt64Array(n).fill(1n)), token_type_ids: tensor(new BigInt64Array(n)) });
    const data = result.last_hidden_state.data as Float32Array;
    const pooled = new Float32Array(384);
    for (let i = 0; i < data.length; i++) pooled[i % pooled.length] += data[i];
    const norm = Math.hypot(...pooled);
    return norm > 0 ? pooled.map(x => x / norm) : null;
  }
  const groups: { route: string; vectors: Float32Array[] }[] = [];
  for (const [route, phrases] of Object.entries(examples)) {
    const vectors = [];
    for (const phrase of phrases) {
      const vector = await embed(phrase);
      if (!vector) throw new Error('Invalid route example');
      vectors.push(vector);
    }
    groups.push({ route, vectors });
  }
  // Over-long input is not classified from a truncated prefix, and an unclear winner is not a solo request: both abstain.
  return async (text: string) => {
    const query = await embed(text);
    if (!query) return 'abstain';
    const scores = groups.map(({ route, vectors }) => ({ route, score: Math.max(...vectors.map(v => v.reduce((s, x, i) => s + x * query[i], 0))) }));
    scores.sort((a, b) => b.score - a.score);
    const [best, next] = scores;
    return best.score >= 0.60 && best.score - next.score >= 0.08 ? best.route : 'abstain';
  };
}

if (import.meta.main && process.send) {
  process.on('disconnect', () => process.exit(0));
  try {
    const classify = await load(process.argv[2]);
    process.on('message', async (text: string) => {
      try { process.send!(await classify(text)); } catch { process.exit(1); }
    });
    process.send('ready');
  } catch { process.exit(1); }
}
