// OS-4b の実験（docs/plan.md）：選出の表を、今の作り方（両者が相手の型を知っている試合）と、相手の型が見えない前提の試合の2通りで作る。
// 組と条件は tools/select/hidden-exp.ts（パーティ2つ × M-8 の上位構築2つ ＝ 4組。お互いにメガストーン持ちがちょうど1匹の選出だけ。1マス16試合）。
// こちら（パーティ）はいつも p1。2通りの試合は、同じマス・同じ試合の番号なら同じ乱数の種で打つ。
// 結果は1試合ずつ data/experiments/os4b/s<分担>.jsonl に足していく：{ p: 組, m: 'perfect'|'hidden', r, c, g: 試合の番号 0〜15, y: こちらの勝ち }。
// 途中で止まっても、次の回はファイルにある試合を飛ばして続きから打つ。仕事は試合の番号の小さい順（全部のマスを1試合ずつ、の順）に並べる。
// 使い方：npx tsx tools/select/hidden-compare.ts [--minutes 分] [--shard 番号 --shards 数] [--threads 数] [--status]
//   --status：打った試合の数と、全部終わったかを data/experiments/os4b/status.json に書くだけ
import { readFileSync, appendFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import { loadShowdown, FORMAT } from '../showdown/load.ts';
import { pairs, EXP, DIR } from './hidden-exp.ts';

const arg = (name: string, d: string) => { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : d; };
const MINUTES = Number(arg('minutes', '10')), SHARD = Number(arg('shard', '0')), SHARDS = Number(arg('shards', '1'));
const THREADS = Number(arg('threads', String(availableParallelism())));
const PS = loadShowdown();
const P = pairs(PS.Dex.forFormat(FORMAT));
// 仕事の並び：試合の番号 → 組 → 2通り → 行 → 列
type Unit = { p: number; m: 'perfect' | 'hidden'; r: number; c: number; g: number };
const units: Unit[] = [];
for (let g = 0; g < EXP.games; g++) for (const pr of P) for (const m of ['perfect', 'hidden'] as const) for (const r of pr.rows) for (const c of pr.cols) units.push({ p: pr.p, m, r, c, g });
const keyOf = (u: Unit) => `${u.p}|${u.m}|${u.r}|${u.c}|${u.g}`;

mkdirSync(DIR, { recursive: true });
const done = new Set<string>();
for (const f of readdirSync(DIR).filter(f => f.endsWith('.jsonl'))) for (const l of readFileSync(`${DIR}/${f}`, 'utf8').split('\n')) { if (!l) continue; try { done.add(keyOf(JSON.parse(l))); } catch { /* 途中で切れた行 */ } }

if (process.argv.includes('--status')) {
  const per = P.map(pr => ({ party: pr.party, rank: pr.rank, rows: pr.rows.length, cols: pr.cols.length, perfect: 0, hidden: 0, need: pr.rows.length * pr.cols.length * EXP.games }));
  for (const u of units) if (done.has(keyOf(u))) per[u.p][u.m]++;
  const status = { total: units.length, finished: done.size, done: units.every(u => done.has(keyOf(u))), pairs: per, at: new Date().toISOString() };
  writeFileSync(`${DIR}/status.json`, JSON.stringify(status, null, 1) + '\n');
  console.log(`打った試合 ${status.finished}/${status.total}${status.done ? '（全部終わった）' : ''}`);
  process.exit(0);
}

const mine = units.filter((u, i) => i % SHARDS === SHARD && !done.has(keyOf(u)));
const OUT = `${DIR}/s${SHARD}.jsonl`;
const deadline = Date.now() + MINUTES * 60000;
const t0 = Date.now();
console.log(`分担 ${SHARD}/${SHARDS}：残り ${mine.length} 試合、${THREADS} 並び、${MINUTES} 分`);
// 乱数の種：組・マス・試合の番号から決める（2通りの試合で同じ）
const seedOf = (u: Unit) => ((u.p + 1) * 2654435761 + u.r * 104729 + u.c * 7919 + u.g * 15485863 + 1) >>> 0;

let next = 0, finished = 0, errs = 0, errGames = 0;
const counts = { perfect: [0, 0], hidden: [0, 0] };
await new Promise<void>(resolve => {
  let alive = 0;
  for (let t = 0; t < THREADS; t++) {
    const w = new Worker(new URL('./hidden-compare-worker.ts', import.meta.url), { execArgv: ['--import', 'tsx'] });
    alive++;
    let cur: Unit | null = null;
    const give = () => {
      if (next >= mine.length || Date.now() > deadline) { cur = null; w.terminate(); return; }
      cur = mine[next++];
      const pr = P[cur.p];
      w.postMessage({ id: keyOf(cur), mode: cur.m, ours: pr.ours, theirs: pr.theirs, r: cur.r, c: cur.c, iters: EXP.iters, seed: seedOf(cur) });
    };
    w.on('message', (msg: any) => {
      if (msg.ready) return give();
      if (cur) {
        if (msg.error) { errs++; console.log(`エラー ${msg.id}：${msg.error}`); }
        else {
          appendFileSync(OUT, JSON.stringify({ ...cur, y: msg.y, ...(msg.errors ? { e: msg.errors } : {}) }) + '\n');
          finished++; if (msg.errors) errGames++;
          counts[cur.m][0] += msg.y; counts[cur.m][1]++;
          if (finished % 50 === 0) console.log(`${finished} 試合（${((Date.now() - t0) / 60000).toFixed(1)} 分）。こちらの勝率 今の作り方 ${(counts.perfect[0] / Math.max(1, counts.perfect[1])).toFixed(3)}（${counts.perfect[1]}）、見えない前提 ${(counts.hidden[0] / Math.max(1, counts.hidden[1])).toFixed(3)}（${counts.hidden[1]}）`);
        }
      }
      give();
    });
    w.on('error', e => { console.log(`手伝いのエラー：${e.message}`); });
    w.on('exit', () => { if (--alive === 0) resolve(); });
  }
});
console.log(`終わり：${finished} 試合（${((Date.now() - t0) / 60000).toFixed(1)} 分）、記録係などのエラーがあった試合 ${errGames}、打てなかった試合 ${errs}、残り ${mine.length - next}`);
