// 強い構築を探す仕組み（docs/plan.md の MT-1）：相性の材料を集める。
// でたらめな構築どうし（src/meta/team.ts）を、メガ1匹のでたらめな選出（先発もでたらめ）で、選出の表と同じAI（探索100回、死に出しは探索）で対戦させる。
// 1試合1行で書き足す：「p1の3匹（先発が先頭、型の番号）|p2の3匹|p1の勝ち（1・0・決着なし0.5）」。
// 使い方：npx tsx tools/meta/sample.ts --out data/meta/games/<名前>.txt [--minutes 分] [--games 試合数] [--seed 種] [--threads 数]
import { readFileSync, appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import { loadShowdown, FORMAT } from '../showdown/load.ts';
import { randomTeam, legalPicks, type PoolSet } from '../../src/meta/team.ts';
import { pickOf } from '../../src/select/cell.ts';

const arg = (k: string, d: string) => { const i = process.argv.indexOf('--' + k); return i >= 0 ? process.argv[i + 1] : d; };
const OUT = arg('out', ''), MINUTES = Number(arg('minutes', '10')), GAMES = Number(arg('games', '1e12')), SEED = Number(arg('seed', '1')), THREADS = Number(arg('threads', String(availableParallelism())));
if (!OUT) { console.error('--out がありません'); process.exit(1); }
mkdirSync(dirname(OUT), { recursive: true });
const PS = loadShowdown();
const validator = PS.TeamValidator.get(FORMAT);
const pool: PoolSet[] = JSON.parse(readFileSync('data/meta/pool.json', 'utf8')).sets;
const IVS = { hp: 31, atk: 31, def: 31, spa: 31, spd: 31, spe: 31 };
const plain = (s: PoolSet) => ({ species: s.species, item: s.item, ability: s.ability, nature: s.nature, evs: s.evs, moves: s.moves });
let st = (SEED * 2654435761) >>> 0 || 1;
const rand = () => { st = (st * 1664525 + 1013904223) >>> 0; return st / 4294967296; };
// Showdown の検査を通る構築だけを使う（同じ種族・同じ持ち物の決まり等）
function team(): number[] {
  for (;;) {
    const t = randomTeam(pool, rand);
    if (t && !validator.validateTeam(t.map(id => ({ ...plain(pool[id]), name: '', level: 50, ivs: IVS })) as any)) return t;
  }
}

const t0 = Date.now();
const deadline = t0 + MINUTES * 60000;
let started = 0, done = 0, errors = 0;
const workers: Worker[] = [];
await new Promise<void>(resolveAll => {
  let alive = THREADS;
  const next = (w: Worker) => {
    if (Date.now() > deadline || started >= GAMES) { w.terminate(); if (--alive === 0) resolveAll(); return; }
    started++;
    const A = team(), B = team();
    const ra = legalPicks(pool, A), rb = legalPicks(pool, B);
    const r = ra[Math.floor(rand() * ra.length)], c = rb[Math.floor(rand() * rb.length)];
    const seed = Math.floor(rand() * 2 ** 31) + 1;
    w.once('message', (m: any) => {
      if (m.error) errors++;
      else { const oa = pickOf(r).order.map(i => A[i]), ob = pickOf(c).order.map(i => B[i]); appendFileSync(OUT, `${oa.join(',')}|${ob.join(',')}|${m.v}\n`); done++; }
      if (done % 200 === 0 && done) console.log(`${done}試合 ${((Date.now() - t0) / 1000).toFixed(0)}秒`);
      next(w);
    });
    w.postMessage({ id: started, ours: A.map(id => plain(pool[id])), theirs: B.map(id => plain(pool[id])), r, c, iters: 100, seed });
  };
  for (let i = 0; i < THREADS; i++) {
    const w = new Worker(new URL('../select/precompute-worker.ts', import.meta.url), { execArgv: ['--import', 'tsx'] });
    workers.push(w);
    w.once('message', () => next(w)); // 準備ができた知らせ
  }
});
console.log(`終わり：${done}試合、エラー ${errors}、${((Date.now() - t0) / 1000).toFixed(0)}秒（${THREADS}並べ）`);
