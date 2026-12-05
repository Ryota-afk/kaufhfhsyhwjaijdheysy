// 強い構築を探す仕組み（docs/plan.md の MT-2）：構築の集まりを、読み合いで釣り合う使われ方と一緒に育てる（ダブルオラクル）。
// 構築 X と Y の値：X の選べる選出（行）× Y の選べる選出（列）の表を、相性の式（src/meta/model.ts）の勝つ確率で埋め、
//   お互いが読み合った釣り合い（src/select/solve.ts）を解いたときの X の勝率。式は左右の差を入れないので、値(X,Y)+値(Y,X)=1。
// 集まりの使われ方：集まりの構築どうしの値の表を解いた釣り合い（同じ構築の集まりを両側が使う、対称なゲーム）。
// 最善の応手：使われ方に対する値の平均が大きい構築を、1匹ずつ入れ替える山登りで探す。
import { winProb, type MetaModel } from './model.ts';
import { legalPicks, randomTeam, type PoolSet } from './team.ts';
import { pickOf } from '../select/cell.ts';
import { solveMatrix } from '../select/solve.ts';

const toID = (s: string) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

/** 構築の選べる選出：表の番号（pickOf の 0〜59）と、型の番号の並び（先発が先頭） */
export function trios(pool: PoolSet[], team: number[]): { r: number[]; order: number[][] } {
  const r = legalPicks(pool, team);
  return { r, order: r.map(k => pickOf(k).order.map(i => team[i])) };
}

export interface PairValue { value: number; row: number[]; col: number[]; rows: number[]; cols: number[] }
/** 構築 X が Y に、選出を読み合ったときの勝率と、お互いの選出の確率（rows・cols は表の番号） */
export function pairValue(m: MetaModel, pool: PoolSet[], X: number[], Y: number[]): PairValue {
  const a = trios(pool, X), b = trios(pool, Y);
  const A = a.order.map(p => b.order.map(q => winProb(m, p, q)));
  const s = solveMatrix(A);
  return { value: s.value, row: s.row, col: s.col, rows: a.r, cols: b.r };
}

/** 集まりどうしの値の表と、釣り合った使われ方 */
export function metaNash(m: MetaModel, pool: PoolSet[], teams: number[][]) {
  const n = teams.length;
  const V = Array.from({ length: n }, () => new Array(n).fill(0.5));
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) { const v = pairValue(m, pool, teams[i], teams[j]).value; V[i][j] = v; V[j][i] = 1 - v; }
  const s = n === 1 ? { value: 0.5, row: [1], col: [1] } : solveMatrix(V);
  // 対称なゲームなので、行の確率と列の確率の平均を使われ方にする（どちらも釣り合いの答え）
  const w = s.row.map((x, i) => (x + s.col[i]) / 2);
  return { V, w, value: s.value };
}

/** 構築の決まり：同じ種族・同じ持ち物は1つまで、メガストーン持ちは1〜2匹 */
export function legalTeam(pool: PoolSet[], t: number[]): boolean {
  if (new Set(t.map(id => pool[id].num)).size !== t.length) return false;
  const items = t.map(id => toID(pool[id].item)).filter(Boolean);
  if (new Set(items).size !== items.length) return false;
  const megas = t.filter(id => pool[id].mega).length;
  return megas >= 1 && megas <= 2;
}

/** 使われ方 w の集まりに対する、構築 X の値の平均（読み合いの釣り合いで） */
export function valueVs(m: MetaModel, pool: PoolSet[], X: number[], teams: number[][], w: number[]): number {
  let v = 0;
  teams.forEach((Y, j) => { if (w[j] > 1e-6) v += w[j] * pairValue(m, pool, X, Y).value; });
  return v;
}

/**
 * 最善の応手を山登りで探す。1歩：6枠 × 型の候補の全部への入れ替えを、相手の選出の確率を今のまま固定した「ふるい」の値で並べ、
 * 上位 screen 個だけ読み合いの値を解き直して、いちばん良くなるものに進む。良くならなければ止める。
 */
export function bestResponse(m: MetaModel, pool: PoolSet[], teams: number[][], w: number[], rand: () => number, opt: { start?: number[]; screen?: number; maxSteps?: number } = {}) {
  const screen = opt.screen ?? 8, maxSteps = opt.maxSteps ?? 40;
  const support = teams.map((t, j) => ({ t, w: w[j] })).filter(x => x.w > 1e-6);
  let X = opt.start ?? randomTeam(pool, rand)!;
  let cur = valueVs(m, pool, X, support.map(s => s.t), support.map(s => s.w));
  let steps = 0;
  for (; steps < maxSteps; steps++) {
    // 相手ごとの選出の確率（今の X に対する釣り合い）を固定する
    const opp = support.map(s => { const pv = pairValue(m, pool, X, s.t); const b = trios(pool, s.t); return { w: s.w, cols: b.order.filter((_, k) => pv.col[k] > 1e-6), p: pv.col.filter(x => x > 1e-6) }; });
    const scored: { t: number[]; v: number }[] = [];
    for (let slot = 0; slot < 6; slot++) for (let id = 0; id < pool.length; id++) {
      if (X.includes(id)) continue;
      const t = X.slice(); t[slot] = id;
      if (!legalTeam(pool, t)) continue;
      const my = trios(pool, t).order;
      // ふるい：固定した相手の選出の確率に対する、いちばん良い選出の勝率（相手が選び直せないぶん、甘めの値）
      let v = 0;
      for (const o of opp) {
        let best = -1;
        for (const p of my) { let s = 0; for (let k = 0; k < o.cols.length; k++) s += o.p[k] * winProb(m, p, o.cols[k]); if (s > best) best = s; }
        v += o.w * best;
      }
      scored.push({ t, v });
    }
    scored.sort((a, b) => b.v - a.v);
    let next: number[] | null = null, nextV = cur;
    for (const c of scored.slice(0, screen)) { const v = valueVs(m, pool, c.t, support.map(s => s.t), support.map(s => s.w)); if (v > nextV + 1e-6) { nextV = v; next = c.t; } }
    if (!next) break;
    X = next; cur = nextV;
  }
  return { team: X, value: cur, steps };
}


