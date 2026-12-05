// OS-4b の実験のまとめ（docs/plan.md）：今の作り方の表と、相手の型が見えない前提の表のどちらから出した選び方が、
// 見えない前提の試合（実際の対戦に近い）で、相手に最善で返されたときに勝てるかを比べる。
// 1. 試合の番号の偶数・奇数で2つに分ける（前半＝学ぶ側、後半＝確かめる側。入れ替えてもう1回）。
// 2. 学ぶ側の試合から、2通りの表それぞれの読み合いの釣り合い（こちらの行の確率 x）を出す。マスの勝率は表を作るときと同じ見積もり（2試合分0.5に寄せる）。
//    今の作り方の表も、同じ番号の試合だけを使う（試合数をそろえる）。全部の16試合を使った場合も、参考に出す。
// 3. 確かめる側の、見えない前提の試合の勝率（そのままの平均）で、x の値 = 相手のいちばん良い列に対するこちらの勝率（列ごとの Σ x・勝率 の最小）を出す。
// 4. 差 = 値（見えない前提の表の x）− 値（今の作り方の表の x）。4組 × 2回の平均。95%の幅は、マスごとに試合を選び直す（ブートストラップ）。
// 採用の基準（提案のとおり）：平均の差が0.02以上、かつ95%の幅の下が0より上。
// 使い方：npx tsx tools/select/hidden-analyze.ts [--boot 回数=500] [--out data/experiments/os4b/result.json]
import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { solveMatrix } from '../../src/select/solve.ts';
import { pairs, EXP, DIR } from './hidden-exp.ts';
import { loadShowdown, FORMAT } from '../showdown/load.ts';

const arg = (name: string, d: string) => { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : d; };
const BOOT = Number(arg('boot', '500')), OUT = arg('out', `${DIR}/result.json`);
const RULE = { gain: 0.02 };
const P = pairs(loadShowdown().Dex.forFormat(FORMAT));
// 組ごと・2通りごとに、マス → 試合の番号 → 勝ち
type Games = Map<string, Map<number, number>>;
const data: Record<'perfect' | 'hidden', Games>[] = P.map(() => ({ perfect: new Map(), hidden: new Map() }));
let lines = 0;
for (const f of existsSync(DIR) ? readdirSync(DIR).filter(f => f.endsWith('.jsonl')) : []) for (const l of readFileSync(`${DIR}/${f}`, 'utf8').split('\n')) {
  if (!l) continue;
  let u: any; try { u = JSON.parse(l); } catch { continue; }
  const m = data[u.p]?.[u.m as 'perfect' | 'hidden']; if (!m) continue;
  const k = `${u.r},${u.c}`; const g = m.get(k) ?? new Map(); g.set(u.g, u.y); m.set(k, g); lines++;
}

let st = 12345; const rand = () => { st = (st * 16807) % 2147483647; return st / 2147483647; };
/** マスの試合の勝ちの並び（fold：0 偶数の番号、1 奇数、-1 全部）。boot なら選び直す */
function ys(m: Games, r: number, c: number, fold: number, boot: boolean): number[] {
  const g = m.get(`${r},${c}`); if (!g) return [];
  const v = [...g.entries()].filter(([n]) => fold < 0 || n % 2 === fold).map(([, y]) => y);
  return boot ? v.map(() => v[Math.floor(rand() * v.length)]) : v;
}
const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length;
/** 表の見積もり（表を作るときと同じ：2試合分0.5に寄せる）から、こちらの行の確率 */
function strategy(pr: typeof P[0], cell: (r: number, c: number) => number[]): number[] {
  const A = pr.rows.map(r => pr.cols.map(c => { const v = cell(r, c); return (v.reduce((a, b) => a + b, 0) + 1) / (v.length + 2); }));
  return solveMatrix(A).row;
}
/** 行の確率 x の値：確かめる側の勝率（そのままの平均。試合がないマスは0.5）で、相手のいちばん良い列に対する勝率 */
function valueOf(pr: typeof P[0], x: number[], cell: (r: number, c: number) => number[]): number {
  let best = Infinity;
  pr.cols.forEach(c => { let s = 0; pr.rows.forEach((r, i) => { if (x[i] > 0) { const v = cell(r, c); s += x[i] * (v.length ? mean(v) : 0.5); } }); best = Math.min(best, s); });
  return best;
}
/** 1回分の計算（boot なら試合を選び直す）。組ごと・回ごとの差 */
function run(boot: boolean) {
  // 同じ選び直しを、学ぶ側と確かめる側で一度ずつ使う
  const cache = new Map<string, number[]>();
  const get = (p: number, m: 'perfect' | 'hidden', r: number, c: number, fold: number) => {
    const k = `${p}|${m}|${r}|${c}|${fold}`;
    let v = cache.get(k); if (!v) { v = ys(data[p][m], r, c, fold, boot); cache.set(k, v); }
    return v;
  };
  return P.map(pr => [0, 1].map(fold => {
    const ev = (r: number, c: number) => get(pr.p, 'hidden', r, c, 1 - fold);
    const xH = strategy(pr, (r, c) => get(pr.p, 'hidden', r, c, fold));
    const xP = strategy(pr, (r, c) => get(pr.p, 'perfect', r, c, fold));
    const xPall = strategy(pr, (r, c) => [...get(pr.p, 'perfect', r, c, 0), ...get(pr.p, 'perfect', r, c, 1)]);
    const vH = valueOf(pr, xH, ev), vP = valueOf(pr, xP, ev), vPall = valueOf(pr, xPall, ev);
    return { vH, vP, vPall, gain: vH - vP, gainAll: vH - vPall };
  }));
}
const point = run(false);
const avg = (res: ReturnType<typeof run>, key: 'gain' | 'gainAll') => mean(res.flat().map(x => x[key]));
const boots: [number, number][] = [];
for (let b = 0; b < BOOT; b++) { const r = run(true); boots.push([avg(r, 'gain'), avg(r, 'gainAll')]); }
const ci = (k: 0 | 1) => { const v = boots.map(x => x[k]).sort((a, b) => a - b); return [v[Math.floor(0.025 * v.length)], v[Math.ceil(0.975 * v.length) - 1]]; };
const gain = avg(point, 'gain'), gainAll = avg(point, 'gainAll');
const [lo, hi] = ci(0), [loAll, hiAll] = ci(1);
// どれだけ打てたか
const coverage = P.map((pr, p) => (['perfect', 'hidden'] as const).map(m => { let n = 0; for (const g of data[p][m].values()) n += g.size; return { m, games: n, need: pr.rows.length * pr.cols.length * EXP.games }; }));
const complete = coverage.flat().every(x => x.games >= x.need);
const r4 = (x: number) => Math.round(x * 1e4) / 1e4;
const result = {
  lines, complete, boot: BOOT, rule: `平均の差 ≥ ${RULE.gain}、かつ95%の幅の下 > 0`,
  gain: r4(gain), ci95: [r4(lo), r4(hi)], adopted: complete && gain >= RULE.gain && lo > 0,
  gainVsAllPerfect: r4(gainAll), ci95VsAllPerfect: [r4(loAll), r4(hiAll)],
  pairs: P.map((pr, p) => ({ party: pr.party, rank: pr.rank, folds: point[p].map(x => ({ hidden: r4(x.vH), perfect: r4(x.vP), perfectAll: r4(x.vPall) })), coverage: coverage[p] })),
  at: new Date().toISOString(),
};
writeFileSync(OUT, JSON.stringify(result, null, 1) + '\n');
console.log(`試合 ${lines}${complete ? '' : '（まだ全部は打てていない）'}`);
for (const x of result.pairs) console.log(`  ${x.party} × M-8 ${x.rank}位：${x.folds.map((f, i) => `回${i + 1} 見えない前提の表 ${f.hidden}／今の表 ${f.perfect}（16試合なら ${f.perfectAll}）`).join('、')}`);
console.log(`差（見えない前提 − 今の作り方）${result.gain}（95%の幅 ${result.ci95.join('〜')}）。今の作り方の表を16試合で作った場合との差 ${result.gainVsAllPerfect}（${result.ci95VsAllPerfect.join('〜')}）`);
console.log(result.adopted ? '採用の基準を満たした' : `採用の基準を満たしていない（${result.rule}${complete ? '' : '、全部打ち終わっていない'}）`);
