// 相性の式（src/select/model.ts）の当たり具合を、表にない構築で測る（docs/plan.md EV-6b）。
// 表を folds 組に分け、1組を外して残りで式を作り、外した組の試合結果を当てさせる（交差検証）。
// 比べる相手：相手を見ない式（こちらの選び方ごとの平均の勝率）と、いつも同じ勝率（全部の平均）。
import { fitPairModel, predictCell, type TrainTable } from './model.ts';
import { SIZE } from './table.ts';

export interface EvalResult {
  tables: number; games: number; folds: number;
  loss: { model: number; row: number; const: number };   // 1試合あたりの対数損失（小さいほど当たる）
  top3: { model: number; row: number; n: number };       // 実際に一番勝った3匹の組が、上位3つに入った相手の数（n 構築のうち）
  calib: { from: number; to: number; games: number; predicted: number; actual: number }[];   // 見積もりの幅ごとの実際の勝率
  perTable: { loss: number; games: number }[];             // 表ごとの損失の合計と試合数（表の並びは渡した順。式どうしを同じ表で比べるため）
}

const clip = (p: number) => Math.min(0.995, Math.max(0.005, p));
const ll = (p: number, y: number, n: number) => -(y * Math.log(clip(p)) + (n - y) * Math.log(1 - clip(p)));
const BINS = [0, 0.3, 0.45, 0.55, 0.7, 1.0001];
// 3匹の組の勝率を比べるのに使う、組ごとの最低の試合数（1表約2千試合・20組で、1組あたり約100試合）
const TRIO_MIN = 40;

export function crossValidate(tables: TrainTable[], opt: { folds?: number; seed?: number; fit?: (t: TrainTable[]) => ReturnType<typeof fitPairModel> } = {}): EvalResult {
  const folds = opt.folds ?? 5, fit = opt.fit ?? (t => fitPairModel(t));
  let st = (opt.seed ?? 1) >>> 0 || 1;
  const rnd = () => { st = (Math.imul(st, 1664525) + 1013904223) >>> 0; return st / 4294967296; };
  const idx = tables.map((_, i) => i);
  for (let i = idx.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [idx[i], idx[j]] = [idx[j], idx[i]]; }
  const L = { model: 0, row: 0, const: 0 }; let N = 0;
  const top3 = { model: 0, row: 0, n: 0 };
  const cb = BINS.slice(0, -1).map(() => ({ n: 0, w: 0, p: 0 }));
  const perTable = tables.map(() => ({ loss: 0, games: 0 }));
  for (let f = 0; f < folds; f++) {
    const testIdx = idx.filter((_, i) => i % folds === f), test = testIdx.map(i => tables[i]);
    const train = idx.filter((_, i) => i % folds !== f).map(i => tables[i]);
    if (!test.length || !train.length) continue;
    const m = fit(train);
    const rn = new Array(SIZE).fill(0), rw = new Array(SIZE).fill(0); let tn = 0, tw = 0;
    for (const t of train) for (let k = 0; k < SIZE * SIZE; k++) { const r = Math.floor(k / SIZE); rn[r] += t.stats.n[k]; rw[r] += t.stats.w[k]; tn += t.stats.n[k]; tw += t.stats.w[k]; }
    const rowP = (k: number) => { const r = Math.floor(k / SIZE); return (rw[r] + 1) / (rn[r] + 2); };
    for (const [ti, t] of test.entries()) {
      const pt = perTable[testIdx[ti]];
      const on = new Array(20).fill(0), ow = new Array(20).fill(0), pm = new Array(20).fill(0), pr = new Array(20).fill(0);
      for (let k = 0; k < SIZE * SIZE; k++) {
        const n = t.stats.n[k]; if (!n) continue;
        const y = t.stats.w[k], p = predictCell(m, t.species, k), q = rowP(k);
        const lm = ll(p, y, n); pt.loss += lm; pt.games += n;
        L.model += lm; L.row += ll(q, y, n); L.const += ll(tw / tn, y, n); N += n;
        const b = BINS.findIndex((x, i) => p >= x && p < BINS[i + 1]);
        cb[b].n += n; cb[b].w += y; cb[b].p += p * n;
        const trio = Math.floor(Math.floor(k / SIZE) / 3);
        on[trio] += n; ow[trio] += y; pm[trio] += p * n; pr[trio] += q * n;
      }
      const ok = [...Array(20).keys()].filter(i => on[i] >= TRIO_MIN);
      if (ok.length < 6) continue;
      const best = ok.reduce((a, b) => ow[a] / on[a] >= ow[b] / on[b] ? a : b);
      const top = (v: number[]) => [...ok].sort((a, b) => v[b] / on[b] - v[a] / on[a]).slice(0, 3);
      top3.n++; if (top(pm).includes(best)) top3.model++; if (top(pr).includes(best)) top3.row++;
    }
  }
  const r4 = (x: number) => Math.round(x * 1e4) / 1e4;
  return {
    tables: tables.length, games: N, folds,
    loss: { model: r4(L.model / N), row: r4(L.row / N), const: r4(L.const / N) },
    top3,
    perTable: perTable.map(x => ({ loss: r4(x.loss), games: x.games })),
    calib: cb.map((c, i) => ({ from: BINS[i], to: Math.min(1, BINS[i + 1]), games: c.n, predicted: c.n ? r4(c.p / c.n) : 0, actual: c.n ? r4(c.w / c.n) : 0 })),
  };
}

/**
 * 新しく作った式に切り替えるか。次のどれかなら切り替えない（前の式を使い続ける）：
 *   1. 相手を見ない式より当たらない（式づくりが壊れている）。
 *   2. 前に切り替えたときの当たり具合より、1試合あたりの損失が tol より大きく悪い。
 * 表の数が違うので損失はぴったりは比べられない。tol は、同じ表で分け方だけを変えたときの揺れより大きくとる。
 */
export const ADOPT_TOL = 0.01;
export function shouldAdopt(now: EvalResult, last: { loss: { model: number } } | null, tol = ADOPT_TOL): { adopt: boolean; reason: string } {
  if (now.loss.model >= now.loss.row) return { adopt: false, reason: `相手を見ない式（${now.loss.row}）より当たらない（${now.loss.model}）` };
  if (last && now.loss.model > last.loss.model + tol) return { adopt: false, reason: `前に使い始めた式の当たり具合（${last.loss.model}）より ${tol} より大きく悪い（${now.loss.model}）` };
  return { adopt: true, reason: last ? `前（${last.loss.model}）と比べて ${now.loss.model}` : '最初の記録' };
}
