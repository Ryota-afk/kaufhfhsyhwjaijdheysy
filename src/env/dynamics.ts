// 環境を回す本体（docs/plan.md EV-4・EV-5）。
// x：構築ごとの使われ方（合計1）。V[i][j]：構築 i が構築 j に、選出を読み合ったときの勝率（相性の式で見積もる）。
// 1歩（1日）：平均より勝つ構築が増える（指数の形のレプリケーター動学）
//   x_i ← x_i × exp(η × (f_i − f̄))、f_i = Σ_j V[i][j] x_j、f̄ = Σ_i x_i f_i、そのあと合計1に直す。
// η（動かす速さ）は、過去の日の順位の動きを当てる確かめ（tools/env/backtest.ts）で決める。η＝0 なら動かさない。
// 現実への寄せ：種族ごとの使われ方（ゲーム内の順位から見積もった割合）に、構築の使われ方の「種族の割合」が合うように、
//   x_i ∝ p0_i × exp(Σ_{s∈構築i} θ_s) の θ を合わせる（p0：集まりの最初の重み）。

/** 構築の使われ方から、種族ごとの「構築に入る割合」を出す。teamSp[i] は構築 i の種族の番号6つ。 */
export function marginals(x: ArrayLike<number>, teamSp: number[][], nSpecies: number): Float64Array {
  const m = new Float64Array(nSpecies);
  for (let i = 0; i < teamSp.length; i++) { const xi = x[i]; if (!xi) continue; for (const s of teamSp[i]) m[s] += xi; }
  return m;
}

/**
 * 現実に合わせる：種族の目標の割合 u（構築に入る割合。番号 s の種族）に、marginals(x) が合うように θ を合わせた x を返す。
 * 種族を1つずつ順に、その種族の割合がちょうど目標になるように θ_s を動かす（構築はその種族を含むか含まないかなので、1回で合う式がある）。
 * これを sweeps 回くり返す（2026-12-15：全部の種族を同時に動かす前のやり方は、本物の集まりで収まらず、目標0.49のアシレーヌが0.005未満になった）。
 * 目標が0の種族は、とても小さい値（1e-6）として扱う。集まりにいない種族は合わせようがないので飛ばす。
 */
export function tilt(p0: ArrayLike<number>, teamSp: number[][], u: ArrayLike<number>, opt: { sweeps?: number; tol?: number } = {}): Float64Array {
  const n = teamSp.length, S = u.length, sweeps = opt.sweeps ?? 200, tol = opt.tol ?? 1e-6;
  const bySp: number[][] = Array.from({ length: S }, () => []);
  teamSp.forEach((t, i) => { for (const s of new Set(t)) bySp[s].push(i); });
  const x = Float64Array.from({ length: n }, (_, i) => Math.max(p0[i], 1e-300));
  let tot = x.reduce((a, b) => a + b, 0);
  for (let i = 0; i < n; i++) x[i] /= tot;
  const clamp = (v: number) => Math.min(1 - 1e-6, Math.max(1e-6, v));
  for (let sw = 0; sw < sweeps; sw++) {
    let worst = 0;
    for (let s = 0; s < S; s++) {
      const idx = bySp[s]; if (!idx.length) continue;
      let m = 0; for (const i of idx) m += x[i];
      const target = clamp(u[s]), mm = clamp(m);
      worst = Math.max(worst, Math.abs(m - target));
      // 含む構築に a、含まない構築に b を掛けて、含む構築の合計を target、全体を1にする
      const a = target / mm, b = (1 - target) / (1 - mm);
      for (let i = 0; i < n; i++) x[i] *= b;
      for (const i of idx) x[i] *= a / b;
    }
    tot = 0; for (let i = 0; i < n; i++) tot += x[i];
    for (let i = 0; i < n; i++) x[i] /= tot;
    if (worst < tol) break;
  }
  return x;
}

/** 勝率の表 V（n×n、行 i が列 j に勝つ率。1次元の並び V[i*n+j]）で、x を1歩動かす。 */
export function replicatorStep(V: ArrayLike<number>, n: number, x: Float64Array, eta: number): Float64Array {
  if (!eta) return x.slice();
  const f = new Float64Array(n);
  let fbar = 0;
  for (let i = 0; i < n; i++) {
    let s = 0; const row = i * n;
    for (let j = 0; j < n; j++) { const xj = x[j]; if (xj) s += V[row + j] * xj; }
    f[i] = s; fbar += x[i] * s;
  }
  const y = new Float64Array(n);
  let tot = 0;
  for (let i = 0; i < n; i++) { y[i] = x[i] * Math.exp(eta * (f[i] - fbar)); tot += y[i]; }
  for (let i = 0; i < n; i++) y[i] /= tot;
  return y;
}

/** 種族の割合どうしの外れ：番号 idx の種族について、差の絶対値の平均 */
export function shareMae(a: ArrayLike<number>, b: ArrayLike<number>, idx: number[]): number {
  let e = 0;
  for (const s of idx) e += Math.abs(a[s] - b[s]);
  return e / Math.max(1, idx.length);
}
