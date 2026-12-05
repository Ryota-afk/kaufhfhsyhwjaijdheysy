// 強い構築を探す仕組み（docs/plan.md の MT-2）の1回のまとめ：分担が確かめた構築のうち、集まりの使われ方に勝ち越したものを集まりに足す。
// 足す決まり：勝率0.52以上、かつ勝率−2×誤差>0.5（指示文 4-5. の設定の比べと同じ）、かつ1000試合以上。同じ構築が複数の分担で見つかったら試合を合わせる。
// 終わる決まり（docs/plan.md の MT-2）：1回で1つも足せなかった。または100回。または最初の回のまとめから3日。
// 使い方：npx tsx tools/meta/step.ts（data/meta/search/eval/i<回>-*.txt を読み、data/meta/search/state.json を書く）
// あわせて、対戦中の推定に使う見つけた構築の使われ方 data/meta/prior.json を書く（MT-4、src/meta/prior.ts）
import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync } from 'node:fs';
import { type PoolSet } from '../../src/meta/team.ts';
import { type MetaModel } from '../../src/meta/model.ts';
import { metaNash } from '../../src/meta/search.ts';
import { buildMetaPrior } from '../../src/meta/prior.ts';
import { readState, STATE } from './state.ts';

export const RULE = { rate: 0.52, minGames: 1000, maxIters: 100, maxDays: 3 };
const pool: PoolSet[] = JSON.parse(readFileSync('data/meta/pool.json', 'utf8')).sets;
const model: MetaModel = JSON.parse(readFileSync('data/meta/model.json', 'utf8'));
const state = readState(pool);
if (state.done) { console.log(`もう終わっている：${state.done}`); process.exit(0); }
const now = new Date();
const iter = state.iter;
const dir = 'data/meta/search/eval';
const files = existsSync(dir) ? readdirSync(dir).filter(f => f.startsWith(`i${iter}-`) && f.endsWith('.txt')).sort() : [];
const key = (t: number[]) => t.slice().sort((a, b) => a - b).join(',');
const found = new Map<string, { team: number[]; model: number; shards: number[]; ys: number[] }>();
for (const f of files) {
  const [head, ...rest] = readFileSync(`${dir}/${f}`, 'utf8').split('\n').filter(Boolean);
  const h = JSON.parse(head);
  if (!h.team) continue; // その分担では新しい構築が見つからなかった
  const ys = rest.map(Number).filter(Number.isFinite);
  const k = key(h.team);
  const e = found.get(k) ?? { team: h.team as number[], model: Number(h.model), shards: [] as number[], ys: [] as number[] };
  e.shards.push(h.shard); e.ys.push(...ys); found.set(k, e);
}
const before = state.population.length;
const nashBefore = metaNash(model, pool, state.population.map(p => p.team));
const have = new Set(state.population.map(p => key(p.team)));
const cands = [...found.values()].map(e => {
  const n = e.ys.length, rate = n ? e.ys.reduce((a, b) => a + b, 0) / n : 0;
  const se = n ? Math.sqrt(e.ys.reduce((a, y) => a + (y - rate) ** 2, 0) / n / n) : 1;
  const added = !have.has(key(e.team)) && n >= RULE.minGames && rate >= RULE.rate && rate - 2 * se > 0.5;
  return { team: e.team, species: e.team.map(id => pool[id].species), shards: e.shards, model: Math.round(e.model * 1e4) / 1e4, games: n, rate: Math.round(rate * 1e4) / 1e4, se: Math.round(se * 1e4) / 1e4, added };
});
for (const c of cands) if (c.added) state.population.push({ team: c.team, iter, rate: c.rate, games: c.games });
const nash = metaNash(model, pool, state.population.map(p => p.team));
const addedN = cands.filter(c => c.added).length;
state.history.push({ iter, at: now.toISOString(), populationBefore: before, weightsBefore: nashBefore.w.map(x => Math.round(x * 1e4) / 1e4), candidates: cands, added: addedN });
state.weights = nash.w.map(x => Math.round(x * 1e4) / 1e4);
state.iter = iter + 1;
if (files.length) state.startedAt ??= now.toISOString();
const days = (now.getTime() - Date.parse(state.startedAt ?? now.toISOString())) / 86400000;
if (!files.length) {
  // 分担が1つも動かなかった（失敗や取り消し）：回を進めず、記録も残さない。次の回に同じ番号でやり直す
  console.log('この回の確かめがない。回は進めない');
  state.iter = iter; state.history.pop();
} else if (addedN === 0) state.done = `回 ${iter} で、勝ち越す新しい構築が見つからなかった`;
else if (state.iter >= RULE.maxIters) state.done = `${RULE.maxIters}回で打ち切り`;
else if (days >= RULE.maxDays) state.done = `${RULE.maxDays}日で打ち切り`;
mkdirSync('data/meta/search', { recursive: true });
writeFileSync(STATE, JSON.stringify(state, null, 1) + '\n');
if (files.length) writeFileSync('data/meta/prior.json', JSON.stringify(buildMetaPrior(model, pool, state.population.map(p => p.team), nash.w)));
for (const c of cands) console.log(`${c.added ? '足す' : '足さない'}：${c.species.join('・')} 勝率 ${c.rate}（誤差 ${c.se}、${c.games}試合、式の値 ${c.model}）`);
console.log(`集まり ${before} → ${state.population.length}${state.done ? `。終わり：${state.done}` : ''}`);
