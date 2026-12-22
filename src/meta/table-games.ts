// 選出の表の試合（こちらのパーティ 対 環境の構築）を、相性の式（src/meta/model.ts）の材料にする（docs/plan.md の EV-3）。
// こちらのパーティの型は、型の一覧（data/meta/pool.json）にないことが多い。そこで、一覧の外の型として番号を後ろに足して一緒に学び、
// 書き出すときに外す（trimModel）。環境の構築の型の番号は、表に書いてある並び（ids）を使う。
import { pickOf } from '../select/cell.ts';
import { SIZE, type TableStats } from '../select/table.ts';
import type { Game, MetaModel } from './model.ts';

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
