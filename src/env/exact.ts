// 画像から読んだ型（持ち物・特性・技・能力ポイント・性格）を、近い型に置きかえずにそのまま使うための部品（docs/plan.md の EV-9b）。
// 読めなかったところだけを、同じ種族の型の候補（data/priors/sets.json）のうち、読めた持ち物・技にいちばん近い型で補う。
import type { SightingMon } from './sightings.ts';

export interface ExactSet { species: string; item: string; ability: string; nature: string; evs: Record<string, number>; moves: string[] }
const toID = (s: string) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

/** そのまま使えるだけ読めているか：持ち物と、技3つ以上 */
export const readEnough = (m: SightingMon) => !!m.item && (m.moves?.length ?? 0) >= 3;

/**
 * 読んだ1匹を、試合に使える型にする。entry：その種族の型の候補（data/priors/sets.json の species[id]）。
 * 能力ポイントと性格は2つとも読めたときだけ使う。技が4つに足りなければ、近い型の技、次によく使われる技で補う。
 */
export function completeSet(m: SightingMon, entry: any): ExactSet | null {
  if (!entry || !readEnough(m)) return null;
  const mv = m.moves!.map(toID), item = toID(m.item!);
  const g = entry.generic?.[0];
  const spread = [...(g?.spreads ?? [])].sort((a: any, b: any) => b.w - a.w)[0];
  const cands: any[] = (entry.seed ?? []).length ? entry.seed : [{ w: 1, item: '', ability: g?.abilities?.[0] ?? '', nature: spread?.nature ?? 'Serious', evs: spread?.evs ?? {}, moves: [] }];
  // 持ち物の一致は技2つ分。残りの同点は、使われ方の多い型
  const total = cands.reduce((a, s) => a + s.w, 0) || 1;
  const score = (s: any) => (toID(s.item) === item ? 2 : 0) + s.moves.filter((x: string) => mv.includes(toID(x))).length + s.w / total;
  const near = [...cands].sort((a, b) => score(b) - score(a))[0];
  const moves = [...m.moves!];
  for (const x of [...near.moves, ...(g?.pool ?? [])]) { if (moves.length >= 4) break; if (!moves.some(y => toID(y) === toID(x))) moves.push(x); }
  const own = !!(m.evs && m.nature);
  return { species: entry.name, item: m.item!, ability: m.ability || near.ability, nature: own ? m.nature! : near.nature, evs: { hp: 0, atk: 0, def: 0, spa: 0, spd: 0, spe: 0, ...(own ? m.evs : near.evs) }, moves };
}
