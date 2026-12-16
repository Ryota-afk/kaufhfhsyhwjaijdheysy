// 控えの予想（相手の6匹のうち、どれが選出に入るか）を、今の環境から作る（docs/plan.md の EV-7）。
// 今の環境（data/env/state.json の teams：構築と、今日の使われ方 now）の構築 T ごとに、
// 使われ方どおりの相手 Y への読み合いの選び方（相性の式 data/meta/model.json で解く。src/meta/search.ts の pairValue）を
// 使われ方で平均し、T の各ポケモンが選出に入る確率を出す。種族ごとに、その種族を含む構築の使われ方で平均する。
// 見つけた構築から作る割合（src/meta/prior.ts の rates）と同じ作り方で、構築の集まりだけを今の環境に替えたもの。
import { pickOf } from '../select/cell.ts';
import { pairValue } from '../meta/search.ts';
import type { MetaModel } from '../meta/model.ts';
import type { PoolSet } from '../meta/team.ts';

const toID = (s: string) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

export interface EnvPrior {
  date: string;                       // 今の環境の日付
  teams: number;                      // 使った構築の数
  coverage: number;                   // 使った構築の使われ方の合計（今の環境全体を1として）
  rates: Record<string, number>;      // 種族 id → 選出に入る割合
  updatedAt: string;
}

/** teams：型の番号6つ、w：使われ方。w の大きい順に上位 top だけ使う（相性の式を解く回数は top の2乗） */
export function envSelectionRates(m: MetaModel, pool: PoolSet[], teams: number[][], w: number[], top: number): { rates: Record<string, number>; used: number; coverage: number } {
  const order = teams.map((t, j) => ({ t, w: w[j] ?? 0 })).filter(x => x.w > 1e-9).sort((a, b) => b.w - a.w).slice(0, top);
  const total = order.reduce((a, x) => a + x.w, 0);
  const sum: Record<string, [number, number]> = {};
  for (const { t: T, w: wT } of order) {
    const incl = [0, 0, 0, 0, 0, 0];
    for (const { t: Y, w: wY } of order) {
      const pv = pairValue(m, pool, T, Y);
      pv.rows.forEach((r, k) => { for (const i of pickOf(r).trio) incl[i] += (wY / total) * pv.row[k]; });
    }
    T.forEach((id, i) => { const sid = toID(pool[id].species); const a = sum[sid] ?? [0, 0]; a[0] += wT * incl[i]; a[1] += wT; sum[sid] = a; });
  }
  const rates: Record<string, number> = {};
  for (const [sid, [p, n]] of Object.entries(sum)) rates[sid] = Math.round((p / n) * 1e4) / 1e4;
  return { rates, used: order.length, coverage: total };
}
