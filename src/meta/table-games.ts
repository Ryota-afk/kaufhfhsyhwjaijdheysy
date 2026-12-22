// 選出の表の試合（こちらのパーティ 対 環境の構築）を、相性の式（src/meta/model.ts）の材料にする（docs/plan.md の EV-3）。
// こちらのパーティの型は、型の一覧（data/meta/pool.json）にないことが多い。そこで、一覧の外の型として番号を後ろに足して一緒に学び、
// 書き出すときに外す（trimModel）。環境の構築の型の番号は、表に書いてある並び（ids）を使う。
import { pickOf } from '../select/cell.ts';
import { SIZE, type TableStats } from '../select/table.ts';
import { winProb, type Game, type MetaModel } from './model.ts';

/** 一覧の外の型に番号をつける。同じ型（1匹ずつの目印が同じ）は、パーティや表が違っても同じ番号 */
export class ExtraSets {
  readonly ids = new Map<string, number>();
  base: number;
  constructor(base: number) { this.base = base; }
  id(key: string): number { let v = this.ids.get(key); if (v === undefined) { v = this.base + this.ids.size; this.ids.set(key, v); } return v; }
  get total() { return this.base + this.ids.size; }
}

/** 1つの表を1試合ずつに直す。ours・theirs は、表の番号の並びどおりの6つの型の番号。勝ちの数 w（決着なしは0.5）は、1試合の値の合計が w になるように分ける */
export function tableGames(st: TableStats, ours: number[], theirs: number[]): Game[] {
  const out: Game[] = [];
  for (let k = 0; k < SIZE * SIZE; k++) {
    if (!st.n[k]) continue;
    const a = pickOf(Math.floor(k / SIZE)).order.map(i => ours[i]), b = pickOf(k % SIZE).order.map(i => theirs[i]);
    for (let i = 0; i < st.n[k]; i++) out.push({ a, b, y: Math.max(0, Math.min(1, st.w[k] - i)) });
  }
  return out;
}

/** 一覧の外の型を外す（番号は一覧の型が先頭なので、先頭 n 個だけ残す） */
export function trimModel(m: MetaModel, n: number): MetaModel {
  return { ...m, n, s: m.s.slice(0, n), l: m.l.slice(0, n), u: m.u.slice(0, n), v: m.v.slice(0, n) };
}

/** 勝ちやすさ（ロジット）を c 倍にする。c＜1 で、見積もりを五分のほうへ縮める（相性は u と v の積なので、それぞれ √c 倍） */
export function scaleModel(m: MetaModel, c: number): MetaModel {
  const q = Math.sqrt(c), v1 = (x: number[]) => x.map(v => v * c), v2 = (x: number[][]) => x.map(r => r.map(v => v * q));
  return { ...m, bias: m.bias * c, s: v1(m.s), l: v1(m.l), u: v2(m.u), v: v2(m.v) };
}

/** 2つの式を同じ試合で比べる：1試合あたりの対数の損失と、差（b−a）の平均・標準誤差。左右の差（bias）は入れない（環境を回すときと同じ使い方） */
export function compareOn(games: Game[], a: MetaModel, b: MetaModel): { n: number; lossA: number; lossB: number; diff: number; se: number } {
  const loss = (m: MetaModel, g: Game) => { const p = Math.min(1 - 1e-9, Math.max(1e-9, winProb(m, g.a, g.b))); return -(g.y * Math.log(p) + (1 - g.y) * Math.log(1 - p)); };
  const la = games.map(g => loss(a, g)), lb = games.map(g => loss(b, g)), d = lb.map((x, i) => x - la[i]);
  const avg = (x: number[]) => x.reduce((p, q) => p + q, 0) / x.length, m = avg(d);
  return { n: games.length, lossA: avg(la), lossB: avg(lb), diff: m, se: Math.sqrt(avg(d.map(x => (x - m) ** 2)) / d.length) };
}
