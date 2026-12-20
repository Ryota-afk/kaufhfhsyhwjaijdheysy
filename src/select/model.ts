// 近い構築の結果から、まだ表のない構築への選出の表を見積もる（種族どうしの相性の足し算）。
// こちらのパーティを決めたうえで、マスの勝率を次の式で表し、保存したすべての表の試合結果に合わせる（重みつきロジスティック回帰）。
//   logit(勝率) = b + Σ（こちらの3匹 a × 相手の3匹の種族 s）W[a][s] / 3 + V[こちらの先発][相手の先発の種族]
// 足せる項（docs/plan.md EV-6c。測って当たり具合が上がったものだけを使う）：
//   R[こちらの行]：こちらの3匹と先発の組そのものの強さ（相手によらない）
//   Q[相手の2匹の組]：相手の3匹のうち2匹の組（3組）の強さ /3（「この2匹が並ぶと強い」）
//   X[相手の2匹の組][こちらの a]：こちらの各ポケモンと、相手の2匹の組の相性 /3
// 相手の種族（や2匹の組）が保存した表に一度も出ていなければ、その項は0（ほかの項だけで見積もる）。
import { pickOf } from './cell.ts';
import { SIZE, type TableStats } from './table.ts';

export interface PairModel {
  b: number; W: Record<string, number[]>; V: Record<string, number[]>;
  R?: number[]; Q?: Record<string, number>; X?: Record<string, number[]>;
  tables: number; games: number;
}
export interface TrainTable { species: string[]; stats: TableStats }
export interface FitOptions { epochs?: number; lr?: number; l2?: number; row?: boolean; oppPair?: boolean; crossPair?: boolean; l2pair?: number }

const sig = (x: number) => 1 / (1 + Math.exp(-x));
// 種族は id（小文字・記号なし）で持つ（構築データの名前と画面の入力のどちらからでも引けるように）
const toID = (s: string) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const pairKey = (a: string, b: string) => a < b ? `${a}+${b}` : `${b}+${a}`;

/** マス k の特徴：こちらの行 r、W の項 (こちらの番号, 相手の種族)、V の項、相手の2匹の組。 */
function features(species: string[], k: number) {
  const r = Math.floor(k / SIZE), c = k % SIZE;
  const a = pickOf(r), o = pickOf(c);
  const w: [number, string][] = [];
  for (const i of a.trio) for (const j of o.trio) w.push([i, toID(species[j])]);
  const os = o.trio.map(j => toID(species[j]));
  const pairs = [pairKey(os[0], os[1]), pairKey(os[0], os[2]), pairKey(os[1], os[2])];
  return { r, ours: a.trio, w, v: [a.lead, toID(species[o.lead])] as [number, string], pairs };
}

export function fitPairModel(tables: TrainTable[], opt: FitOptions = {}): PairModel {
  const epochs = opt.epochs ?? 400, lr = opt.lr ?? 0.05, l2 = opt.l2 ?? 1e-4, l2pair = opt.l2pair ?? l2;
  const W: Record<string, number[]> = {}, V: Record<string, number[]> = {}, Qa: Record<string, number[]> = {}, X: Record<string, number[]> = {};
  const R = new Array(SIZE).fill(0);
  const get = (M: Record<string, number[]>, s: string, len = 6) => M[s] ?? (M[s] = new Array(len).fill(0));
  let games = 0;
  // 1つのマス：項の並び（配列, 位置, 重み）
  const rows: { t: [number[], number, number][]; n: number; y: number }[] = [];
  for (const t of tables) for (let k = 0; k < SIZE * SIZE; k++) {
    const n = t.stats.n[k]; if (!n) continue;
    const f = features(t.species, k);
    const terms: [number[], number, number][] = f.w.map(([i, s]) => [get(W, s), i, 1 / 3]);
    terms.push([get(V, f.v[1]), f.v[0], 1]);
    if (opt.row) terms.push([R, f.r, 1]);
    if (opt.oppPair) for (const p of f.pairs) terms.push([get(Qa, p, 1), 0, 1 / 3]);
    if (opt.crossPair) for (const p of f.pairs) for (const i of f.ours) terms.push([get(X, p), i, 1 / 9]);
    rows.push({ t: terms, n, y: t.stats.w[k] / n });
    games += n;
  }
  const bias = [0];
  const pack = (): PairModel => ({
    b: bias[0], W, V, tables: tables.length, games,
    ...(opt.row ? { R } : {}),
    ...(opt.oppPair ? { Q: Object.fromEntries(Object.entries(Qa).map(([k, v]) => [k, v[0]])) } : {}),
    ...(opt.crossPair ? { X } : {}),
  });
  if (!rows.length) return { ...pack(), games: 0 };
  const total = rows.reduce((a, r) => a + r.n, 0);
  const pairArrs = new Set<number[]>([...Object.values(Qa), ...Object.values(X)]);
  // 全部のマスで勾配（試合数で重みをつけた平均）を足してから、Adam で動かす
  const params = [bias, ...Object.values(W), ...Object.values(V), ...(opt.row ? [R] : []), ...Object.values(Qa), ...Object.values(X)];
  const m1 = new Map(params.map(p => [p, new Array(p.length).fill(0)])), m2 = new Map(params.map(p => [p, new Array(p.length).fill(0)]));
  const grad = new Map(params.map(p => [p, new Array(p.length).fill(0)]));
  for (let e = 1; e <= epochs; e++) {
    for (const g of grad.values()) g.fill(0);
    const gb = grad.get(bias)!;
    for (const r of rows) {
      let z = bias[0];
      for (const [arr, i, wt] of r.t) z += arr[i] * wt;
      const g = r.n * (sig(z) - r.y) / total;
      gb[0] += g;
      for (const [arr, i, wt] of r.t) grad.get(arr)![i] += g * wt;
    }
    for (const p of params) {
      const g = grad.get(p)!, a = m1.get(p)!, v = m2.get(p)!;
      const reg = p === bias ? 0 : pairArrs.has(p) ? l2pair : l2;
      for (let i = 0; i < p.length; i++) {
        const gi = g[i] + reg * p[i];
        a[i] = 0.9 * a[i] + 0.1 * gi; v[i] = 0.999 * v[i] + 0.001 * gi * gi;
        p[i] -= lr * (a[i] / (1 - 0.9 ** e)) / (Math.sqrt(v[i] / (1 - 0.999 ** e)) + 1e-8);
      }
    }
  }
  return pack();
}

/** 相手の6匹の種族 species に対する、マス k の勝率の見積もり。 */
export function predictCell(m: PairModel, species: string[], k: number): number {
  const f = features(species, k);
  let z = m.b + (m.V[f.v[1]]?.[f.v[0]] ?? 0);
  for (const [i, s] of f.w) z += (m.W[s]?.[i] ?? 0) / 3;
  if (m.R) z += m.R[f.r] ?? 0;
  if (m.Q) for (const p of f.pairs) z += (m.Q[p] ?? 0) / 3;
  if (m.X) for (const p of f.pairs) for (const i of f.ours) z += (m.X[p]?.[i] ?? 0) / 9;
  return sig(z);
}
