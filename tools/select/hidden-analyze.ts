// OS-4b の実験のまとめ（docs/plan.md）：今の作り方の表（両者が相手の型を知っている試合）が、相手の型が見えない前提の試合
// （実際の対戦に近い）の勝率から、ばらつきより大きくずれているかを見る（2026-12-05 利用者の承認「案2」）。
// 判定（表のずれ）：
// 1. マスごとに、ずれ d = 今の作り方の勝率 − 見えない前提の勝率（どちらも16試合のそのままの平均）。
// 2. 組ごとに、全部のマスに同じだけのずれ（平均のずれ）を引く。表の全部のマスに同じ数を足しても、読み合いの選び方は変わらないため。
// 3. 残ったずれの2乗の平均から、試合数が限られることによるばらつき（2つの平均のばらつきの和）を引いた値を、本当のずれの大きさの2乗 τ² とする。
//    4組の平均を取り、τ = √τ²（マス1つあたりの、本当の勝率のずれの大きさ）。95%の幅は、組ごとにマスを選び直す（ブートストラップ）。
// 採用の基準：τ が0.04以上、かつ τ² の95%の幅の下が0より上。
//   0.04 の決め方：作り物のデータ（.build/os4b-syn.ts の形）で、3割の行だけ今の作り方が0.1強く見えるずれ（τ ≈ 0.046）のとき、
//   今の作り方の表で選ぶと、見えない前提の表で選ぶより勝率が約0.027低かった。最初の提案の基準（選出の勝率の差0.02）に近いずれの大きさにした。
//   ずれの形が違えば、この対応は変わる（弱点）。
// 参考（判定には使わない）：最初の提案の比べ（試合を半分に分け、前半から選び方を出し、後半の見えない前提の試合で、相手に最善で返されたときの勝率を比べる）。
//   1マス16試合では差0.04でも見分けられないと、作り物のデータで分かっている。
// 使い方：npx tsx tools/select/hidden-analyze.ts [--boot 回数=1000] [--boot-ref 参考の回数=200] [--out data/experiments/os4b/result.json]
import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { solveMatrix } from '../../src/select/solve.ts';
import { pairs, EXP, DIR } from './hidden-exp.ts';
import { loadShowdown, FORMAT } from '../showdown/load.ts';

const arg = (name: string, d: string) => { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : d; };
const BOOT = Number(arg('boot', '1000')), BOOT_REF = Number(arg('boot-ref', '200')), OUT = arg('out', `${DIR}/result.json`);
const RULE = { tau: 0.04 };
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
// ---- 判定：表のずれ ----
/** 組ごとのマスの、ずれと、試合数によるばらつき（両方2試合以上のマスだけ） */
const cellsOf = P.map(pr => {
  const out: { d: number; v: number }[] = [];
  for (const r of pr.rows) for (const c of pr.cols) {
    const a = ys(data[pr.p].perfect, r, c, -1, false), b = ys(data[pr.p].hidden, r, c, -1, false);
    if (a.length < 2 || b.length < 2) continue;
    const va = a.reduce((x, y) => x + (y - mean(a)) ** 2, 0) / (a.length - 1) / a.length;
    const vb = b.reduce((x, y) => x + (y - mean(b)) ** 2, 0) / (b.length - 1) / b.length;
    out.push({ d: mean(a) - mean(b), v: va + vb });
  }
  return out;
});
/** 組の τ²（平均のずれを引いた残りの2乗の平均 − ばらつき）と平均のずれ */
function tau2(cells: { d: number; v: number }[]) {
  const n = cells.length; if (n < 2) return { t2: NaN, shift: NaN };
  const shift = mean(cells.map(x => x.d));
  // 平均を引くと残りの2乗は (n−1)/n 倍に小さくなるので、n/(n−1) 倍して戻す
  const t2 = cells.reduce((a, x) => a + (x.d - shift) ** 2, 0) / (n - 1) - cells.reduce((a, x) => a + x.v, 0) / n;
  return { t2, shift };
}
const tauPoint = cellsOf.map(tau2);
const pooled = (xs: { t2: number }[]) => mean(xs.map(x => x.t2));
const t2All = pooled(tauPoint);
const t2Boot: number[] = [];
for (let b = 0; b < BOOT; b++) t2Boot.push(pooled(cellsOf.map(cs => tau2(cs.map(() => cs[Math.floor(rand() * cs.length)])))));
t2Boot.sort((a, b) => a - b);
const t2Lo = t2Boot[Math.floor(0.025 * t2Boot.length)], t2Hi = t2Boot[Math.ceil(0.975 * t2Boot.length) - 1];
const tauOf = (t2: number) => Math.sqrt(Math.max(0, t2));

// ---- 参考：最初の提案の比べ ----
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
for (let b = 0; b < BOOT_REF; b++) { const r = run(true); boots.push([avg(r, 'gain'), avg(r, 'gainAll')]); }
const ci = (k: 0 | 1) => { const v = boots.map(x => x[k]).sort((a, b) => a - b); return [v[Math.floor(0.025 * v.length)], v[Math.ceil(0.975 * v.length) - 1]]; };
const gain = avg(point, 'gain'), gainAll = avg(point, 'gainAll');
const [lo, hi] = ci(0), [loAll, hiAll] = ci(1);
// どれだけ打てたか
const coverage = P.map((pr, p) => (['perfect', 'hidden'] as const).map(m => { let n = 0; for (const g of data[p][m].values()) n += g.size; return { m, games: n, need: pr.rows.length * pr.cols.length * EXP.games }; }));
const complete = coverage.flat().every(x => x.games >= x.need);
const r4 = (x: number) => Math.round(x * 1e4) / 1e4;
const result = {
  lines, complete, boot: BOOT, rule: `τ ≥ ${RULE.tau}、かつ τ² の95%の幅の下 > 0`,
  tau: r4(tauOf(t2All)), tau2: r4(t2All), tau2ci95: [r4(t2Lo), r4(t2Hi)], tauCi95: [r4(tauOf(t2Lo)), r4(tauOf(t2Hi))],
  adopted: complete && tauOf(t2All) >= RULE.tau && t2Lo > 0,
  reference: { note: '最初の提案の比べ（判定には使わない）', boot: BOOT_REF, gain: r4(gain), ci95: [r4(lo), r4(hi)], gainVsAllPerfect: r4(gainAll), ci95VsAllPerfect: [r4(loAll), r4(hiAll)] },
  pairs: P.map((pr, p) => ({ party: pr.party, rank: pr.rank, cells: cellsOf[p].length, tau: r4(tauOf(tauPoint[p].t2)), tau2: r4(tauPoint[p].t2), shift: r4(tauPoint[p].shift),
    folds: point[p].map(x => ({ hidden: r4(x.vH), perfect: r4(x.vP), perfectAll: r4(x.vPall) })), coverage: coverage[p] })),
  at: new Date().toISOString(),
};
writeFileSync(OUT, JSON.stringify(result, null, 1) + '\n');
console.log(`試合 ${lines}${complete ? '' : '（まだ全部は打てていない）'}`);
for (const x of result.pairs) console.log(`  ${x.party} × M-8 ${x.rank}位：マス ${x.cells}、ずれの大きさ τ ${x.tau}、平均のずれ（今の作り方 − 見えない前提）${x.shift}`);
console.log(`ずれの大きさ τ ${result.tau}（95%の幅 ${result.tauCi95.join('〜')}）`);
console.log(`参考（最初の提案の比べ）：選出の勝率の差 ${result.reference.gain}（95%の幅 ${result.reference.ci95.join('〜')}）`);
console.log(result.adopted ? '採用の基準を満たした' : `採用の基準を満たしていない（${result.rule}${complete ? '' : '、全部打ち終わっていない'}）`);
