// 強い構築を探す仕組み（docs/plan.md の MT-2）の1回分の分担：最善の応手を探して、試合で確かめる。
// 1. 今の相性の式（data/meta/model.json）と構築の集まり（data/meta/search/state.json）から、集まりの釣り合った使われ方を求める（どの分担でも同じ答え）。
// 2. 分担ごとに違う種で、山登りを --restarts 回やり直し、使われ方に対する値がいちばん大きい構築を選ぶ（Showdown の検査を通るものだけ、集まりにないものだけ）。
// 3. その構築を、使われ方どおりに引いた相手と --games 試合（または --minutes 分）対戦させる。選出はお互いに、式で解いた読み合いの確率から引く。左右は交互。
// 書くもの：data/meta/search/eval/i<回>-<分担>.txt（1行目は構築と式の値の JSON、2行目からは1試合1行で、見つけた構築から見た勝ち 1・0・0.5）、
//          data/meta/games/s<回>-<分担>.txt（相性の式の材料。tools/meta/sample.ts と同じ形）。
// 同じ回をもう一度動かすと、もう打った試合の続きから打つ（打ち終わっていれば何もしない）。
// 使い方：npx tsx tools/meta/br.ts --shard 番号 [--games 2000] [--minutes 40] [--restarts 10] [--threads 数]
import { readFileSync, appendFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import { loadShowdown, FORMAT } from '../showdown/load.ts';
import { type PoolSet } from '../../src/meta/team.ts';
import { type MetaModel } from '../../src/meta/model.ts';
import { metaNash, bestResponse, pairValue } from '../../src/meta/search.ts';
import { readState } from './state.ts';
import { pickOf as pickOrder } from '../../src/select/cell.ts';

const arg = (k: string, d: string) => { const i = process.argv.indexOf('--' + k); return i >= 0 ? process.argv[i + 1] : d; };
const SHARD = Number(arg('shard', '0')), GAMES = Number(arg('games', '2000')), MINUTES = Number(arg('minutes', '40'));
const RESTARTS = Number(arg('restarts', '10')), THREADS = Number(arg('threads', String(availableParallelism())));
const pool: PoolSet[] = JSON.parse(readFileSync('data/meta/pool.json', 'utf8')).sets;
const model: MetaModel = JSON.parse(readFileSync('data/meta/model.json', 'utf8'));
const state = readState(pool);
const iter = state.iter;
const PS = loadShowdown();
const validator = PS.TeamValidator.get(FORMAT);
const IVS = { hp: 31, atk: 31, def: 31, spa: 31, spd: 31, spe: 31 };
const plain = (s: PoolSet) => ({ species: s.species, item: s.item, ability: s.ability, nature: s.nature, evs: s.evs, moves: s.moves });
const valid = (t: number[]) => !validator.validateTeam(t.map(id => ({ ...plain(pool[id]), name: '', level: 50, ivs: IVS })) as any);
const key = (t: number[]) => t.slice().sort((a, b) => a - b).join(',');

let st = ((iter + 1) * 7919 + SHARD * 104729 + 1) >>> 0;
const rand = () => { st = (st * 1664525 + 1013904223) >>> 0; return st / 4294967296; };

const teams = state.population.map(p => p.team);
const t0 = Date.now();
const nash = metaNash(model, pool, teams);
const have = new Set(teams.map(key));
let best: { team: number[]; value: number } | null = null;
for (let k = 0; k < RESTARTS; k++) {
  const r = bestResponse(model, pool, teams, nash.w, rand);
  if (have.has(key(r.team)) || !valid(r.team)) continue;
  if (!best || r.value > best.value) best = { team: r.team, value: r.value };
}
console.log(`回 ${iter}、分担 ${SHARD}：集まり ${teams.length}、釣り合いの値 ${nash.value.toFixed(3)}、探す時間 ${((Date.now() - t0) / 1000).toFixed(0)}秒`);
const EVAL = `data/meta/search/eval/i${iter}-${SHARD}.txt`, GOUT = `data/meta/games/s${iter}-${SHARD}.txt`;
mkdirSync('data/meta/search/eval', { recursive: true });
mkdirSync('data/meta/games', { recursive: true });
if (!best) {
  // 見つからなかったことも書く（まとめが「この分担は動いた」と分かるように）
  writeFileSync(EVAL, JSON.stringify({ iter, shard: SHARD, team: null, population: teams.length }) + '\n');
  console.log('集まりにない新しい構築が見つからなかった'); process.exit(0);
}
console.log(`見つけた構築：${best.team.map(id => pool[id].species).join('・')}（式の値 ${best.value.toFixed(3)}）`);

if (!existsSync(EVAL)) writeFileSync(EVAL, JSON.stringify({ iter, shard: SHARD, team: best.team, model: best.value, population: teams.length, weights: nash.w.map(x => Math.round(x * 1e4) / 1e4) }) + '\n');
const X = best.team;
// 相手ごとの選出の読み合いは試合のたびに同じなので、先に解いておく
const pv = teams.map(Y => pairValue(model, pool, X, Y));
const draw = (p: number[]) => { let u = rand(), k = 0; for (; k < p.length - 1; k++) { u -= p[k]; if (u <= 0) break; } return k; };
const support = nash.w.map((w, j) => ({ w, j })).filter(x => x.w > 1e-6);
const drawOpp = () => { let u = rand(); for (const s of support) { u -= s.w; if (u <= 0) return s.j; } return support[support.length - 1].j; };

const deadline = t0 + MINUTES * 60000;
let started = 0, done = 0, errors = 0, score = 0;
// 同じ回をやり直したとき（前の回のまとめが保存されなかった等）は、もう打った試合の続きから打つ。
// 乱数を、打った試合の数だけ同じ順に進めてから始める（前は最初の試合から打ち直し、同じ試合が重複して材料に入った。2026-12-05）
const already = readFileSync(EVAL, 'utf8').split('\n').slice(1).filter(Boolean).length;
for (; started < already; started++) { const j = drawOpp(); draw(pv[j].row); draw(pv[j].col); rand(); }
if (already) console.log(`もう打った試合 ${already}。続きから打つ`);
if (started >= GAMES) { console.log('この回の試合はもう打ち終わっている'); process.exit(0); }
await new Promise<void>(resolveAll => {
  let alive = THREADS;
  const next = (w: Worker) => {
    if (Date.now() > deadline || started >= GAMES) { w.terminate(); if (--alive === 0) resolveAll(); return; }
    const g = started++;
    const j = drawOpp(), Y = teams[j], v = pv[j];
    const r = v.rows[draw(v.row)], c = v.cols[draw(v.col)];
    const xFirst = g % 2 === 0;
    const seed = Math.floor(rand() * 2 ** 31) + 1;
    w.once('message', (m: any) => {
      if (m.error) { errors++; if (errors <= 5) console.log('エラー:', m.error); }
      else {
        const y = xFirst ? m.v : 1 - m.v;
        appendFileSync(EVAL, `${y}\n`);
        const [pa, pb, ra, rb] = xFirst ? [X, Y, r, c] : [Y, X, c, r];
        const { order: oa } = pickOrder(ra), { order: ob } = pickOrder(rb);
        appendFileSync(GOUT, `${oa.map(i => pa[i]).join(',')}|${ob.map(i => pb[i]).join(',')}|${m.v}\n`);
        done++; score += y;
        if (done % 200 === 0) console.log(`${done}試合 勝率 ${(score / done).toFixed(3)} ${((Date.now() - t0) / 1000).toFixed(0)}秒`);
      }
      next(w);
    });
    const [ours, theirs, rr, cc] = xFirst ? [X, Y, r, c] : [Y, X, c, r];
    w.postMessage({ id: g, ours: ours.map(id => plain(pool[id])), theirs: theirs.map(id => plain(pool[id])), r: rr, c: cc, iters: 100, seed });
  };
  for (let i = 0; i < THREADS; i++) {
    const w = new Worker(new URL('../select/precompute-worker.ts', import.meta.url), { execArgv: ['--import', 'tsx'] });
    w.once('message', () => next(w));
  }
});
console.log(`終わり：${done}試合、勝率 ${(score / Math.max(1, done)).toFixed(3)}、エラー ${errors}、${((Date.now() - t0) / 1000).toFixed(0)}秒（${THREADS}並べ）`);
