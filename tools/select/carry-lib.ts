// パーティを変えたときの選出の表の引き継ぎ（src/select/remap.ts）を、保存した表のファイルに当てる部分。
// 引き継ぎは <保存先>/<パーティ>/carry/<表のファイル名> に置く（表のファイルとは別。動いている裏の計算が表を書いても、ぶつからない）。
// 1匹ずつの型の目印（mons）を持つ表は、引き継ぎのファイルがなくても、その場で写せる。
import { readFileSync, existsSync } from 'node:fs';
import { slotMap, remapStats, addStats, unpackCarry, type Carry } from '../../src/select/remap.ts';
import type { TableStats } from '../../src/select/table.ts';

export const carryFile = (dir: string, f: string) => `${dir}/carry/${f}`;
export function loadCarry(dir: string, f: string): Carry | null {
  const p = carryFile(dir, f);
  return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null;
}
const sameAi = (a: any, b: any) => a?.iters === b?.iters && a?.n0 === b?.n0 && (a?.faint ?? 'random') === (b?.faint ?? 'random') && (a?.play ?? 'perfect') === (b?.play ?? 'perfect');

/**
 * 今のパーティ（key、1匹ずつの目印 keys）で使える試合。使えないときは null。
 * - 今のパーティの表：そのまま。引き継ぎがあり、まだ足していなければ足す（carried に前の目印がない）
 * - 前のパーティの表で、1匹ずつの目印があるもの：その場で写す
 * - 前のパーティの表で、引き継ぎのファイルがあるもの：引き継ぎだけ（中身は同じ試合なので、表のほうは使わない）
 * ai を渡すと、AI の設定が同じ試合だけを使う（先回りの計算で続きを打つとき）
 */
export function usableStats(s: any, carry: Carry | null, key: string, keys: string[], ai?: any): (TableStats & { from: 'same' | 'mons' | 'carry'; carried?: string }) | null {
  const okCarry = carry && carry.to === key && (!ai || sameAi(carry.ai, ai)) ? carry : null;
  if (s && s.partyKey === key) {
    if (okCarry && !(s.carried ?? []).includes(okCarry.from)) return { ...addStats(s, unpackCarry(okCarry)), from: 'same', carried: okCarry.from };
    return { n: s.n, w: s.w, from: 'same' };
  }
  if (s && Array.isArray(s.mons) && (!ai || sameAi(s.ai, ai))) {
    const r = remapStats(s, slotMap(s.mons, keys));
    return r.rows.length ? { n: r.n, w: r.w, from: 'mons' } : null;
  }
  if (okCarry && (!s || s.partyKey === okCarry.from)) return { ...unpackCarry(okCarry), from: 'carry', carried: okCarry.from };
  return null;
}
