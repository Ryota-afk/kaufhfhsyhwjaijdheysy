// 強い構築を探す仕組み（docs/plan.md の MT-4）：見つけた構築の使われ方から、対戦中の推定に使う最初の確率を作る。
// 1. 型の割合：種族ごとに、見つけた構築での型（持ち物と技4つで見分ける）の使われ方 = Σ（その型を含む構築の使われ方）。
// 2. 選出に入る割合：見つけた構築 T ごとに、使われ方どおりの相手 Y への読み合いの選び方（相性の式で解く）を使われ方で平均し、
//    各ポケモンが選出に入る確率を出す。種族ごとに、その種族を含む構築の使われ方で平均する。
// 使い方：data/meta/prior.json（tools/meta/step.ts が書く）を、applyMetaPrior（型の割合）と BenchModel（選出に入る割合）に渡す。
import { pickOf } from '../select/cell.ts';
import { pairValue } from './search.ts';
import type { MetaModel } from './model.ts';
import type { PoolSet } from './team.ts';
import type { PriorEntry } from '../infer/sets.ts';

const toID = (s: string) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
/** 型の目印：持ち物と技4つ（tools/meta/pool.ts が同じ型をまとめるときと同じ） */
export const metaSetKey = (s: { item: string; moves: string[] }) => toID(s.item) + '|' + s.moves.map(toID).sort().join();

export interface MetaPrior {
  teams: number;                                  // 使われ方が0より大きい構築の数
  sets: Record<string, Record<string, number>>;   // 種族 id → 型の目印 → 使われ方
  rates: Record<string, number>;                  // 種族 id → 選出に入る割合
  updatedAt: string;
}

export function buildMetaPrior(m: MetaModel, pool: PoolSet[], teams: number[][], w: number[]): MetaPrior {
  const sets: Record<string, Record<string, number>> = {};
  const rateSum: Record<string, [number, number]> = {};
  const support = teams.map((t, j) => ({ t, w: w[j] ?? 0 })).filter(x => x.w > 1e-6);
  for (const { t: T, w: wT } of support) {
    for (const id of T) {
      const s = pool[id], sid = toID(s.species);
      (sets[sid] ??= {})[metaSetKey(s)] = (sets[sid][metaSetKey(s)] ?? 0) + wT;
    }
    // 使われ方どおりの相手に対する、T の選出の確率（相手ごとの読み合いの釣り合いを使われ方で平均）
    const incl = [0, 0, 0, 0, 0, 0];
    for (const { t: Y, w: wY } of support) {
      const pv = pairValue(m, pool, T, Y);
      pv.rows.forEach((r, k) => { for (const i of pickOf(r).trio) incl[i] += wY * pv.row[k]; });
    }
    T.forEach((id, i) => { const sid = toID(pool[id].species); const a = rateSum[sid] ?? [0, 0]; a[0] += wT * incl[i]; a[1] += wT; rateSum[sid] = a; });
  }
  // 見つけた構築に出てくる種族は、その種族の型の候補を全部、使われ方0から表に入れる（使われなかった型の重みを下げるため）
  for (const s of pool) { const sid = toID(s.species); if (sets[sid]) sets[sid][metaSetKey(s)] ??= 0; }
  const rates: Record<string, number> = {};
  for (const [sid, [p, n]] of Object.entries(rateSum)) rates[sid] = Math.round((p / n) * 1e4) / 1e4;
  for (const v of Object.values(sets)) for (const k of Object.keys(v)) v[k] = Math.round(v[k] * 1e4) / 1e4;
  return { teams: support.length, sets, rates, updatedAt: new Date().toISOString() };
}

/** 見つけた構築の使われ方を、1種族の型の重みに混ぜる割合（残りは今の重み。使われ方0の型も消さないため） */
export const META_MIX = 0.9;

/**
 * 最初の確率（data/priors/sets.json の形）の型の重みを、見つけた構築の使われ方に寄せる。
 * 見つけた構築に出てくる種族だけ、その種族の型のうち見つけた構築の型の候補にあるもの（同じ目印の型）の重みの合計は変えずに、
 * 中の割合を「META_MIX × 使われ方の割合 ＋ (1−META_MIX) × 今の割合」にする。それ以外の型と「それ以外の型の割合」は変えない。
 */
export function applyMetaPrior<T extends { species: Record<string, PriorEntry> }>(priors: T, mp: MetaPrior | null | undefined): T {
  if (!mp) return priors;
  const species: Record<string, PriorEntry> = {};
  for (const [id, e] of Object.entries(priors.species)) {
    const use = mp.sets[id];
    const useTotal = use ? Object.values(use).reduce((a, b) => a + b, 0) : 0;
    if (!use || useTotal <= 0) { species[id] = e; continue; }
    // 見つけた構築の型の候補にある目印（使われ方0のものも含む）は、使われ方の表にあるものだけ。ないものは今のまま
    const groupW = new Map<string, number>();
    for (const s of e.seed) { const k = metaSetKey(s); if (k in use) groupW.set(k, (groupW.get(k) ?? 0) + s.w); }
    const S = [...groupW.values()].reduce((a, b) => a + b, 0);
    if (S <= 0) { species[id] = e; continue; }
    const share = (k: string) => META_MIX * (use[k] ?? 0) / useTotal + (1 - META_MIX) * (groupW.get(k) ?? 0) / S;
    // 使われ方の表の目印のうち、この種族の型にあるものだけで割合を合計1にし直す
    const shareTotal = [...groupW.keys()].reduce((a, k) => a + share(k), 0);
    const seed = e.seed.map(s => { const k = metaSetKey(s); const g = groupW.get(k); return g ? { ...s, w: S * (share(k) / shareTotal) * (s.w / g) } : s; });
    species[id] = { ...e, seed };
  }
  return { ...priors, species };
}
