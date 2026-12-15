// 環境を回す仕組みの構築の集まり（docs/plan.md EV-2）。
// 構築は、相性の式（src/meta/model.ts）が知っている型の一覧（data/meta/pool.json）の番号6つで表す。
// 実際の構築の1匹（種族と持ち物）は、型の一覧の同じ種族の型に当てはめる：同じ持ち物の型があればそれ、
// なければ「持ち物の割合」（ゲーム内データ）がいちばん高い持ち物の型、それもなければ重い型。
// 型の一覧は種族ごとに1〜3型しかないので、技・能力ポイントは実際の構築と違うことがある。
import { legalTeam } from '../meta/search.ts';
import type { PoolSet } from '../meta/team.ts';

const toID = (s: string) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

export interface PoolIndex { pool: PoolSet[]; bySpecies: Map<string, PoolSet[]> }

export function indexPool(pool: PoolSet[]): PoolIndex {
  const bySpecies = new Map<string, PoolSet[]>();
  for (const s of pool) {
    const k = toID(s.species);
    if (!bySpecies.has(k)) bySpecies.set(k, []);
    bySpecies.get(k)!.push(s);
  }
  for (const l of bySpecies.values()) l.sort((a, b) => b.w - a.w);
  return { pool, bySpecies };
}

/** 種族の型の候補を、使いたい順に並べる。item があれば同じ持ち物の型を先に。itemShare（持ち物 id → 割合）があれば割合の高い順 */
export function candidates(ix: PoolIndex, species: string, item = '', itemShare?: Map<string, number>, moves: string[] = []): PoolSet[] {
  const l = ix.bySpecies.get(toID(species)) ?? [];
  // 技が分かっていれば、同じ技の多い型を先に（持ち物の一致の次）
  const mv = new Set(moves.map(toID));
  const same = (s: PoolSet) => mv.size ? s.moves.filter(m => mv.has(toID(m))).length : 0;
  const score = (s: PoolSet) => (item && toID(s.item) === toID(item) ? 10 : 0) + same(s) + (itemShare?.get(toID(s.item)) ?? 0) + s.w * 1e-3;
  return [...l].sort((a, b) => score(b) - score(a));
}

/**
 * 6匹（種族と、分かれば持ち物）を、決まり（同じ種族・持ち物は1つまで、メガストーン持ち1〜2匹）を満たす型の番号6つにする。
 * 各匹の候補を順に試し（深さ優先）、最初に決まりを満たした組を返す。作れなければ null。
 */
export function assemble(ix: PoolIndex, mons: { species: string; item?: string; moves?: string[] }[], itemShareOf?: (species: string) => Map<string, number> | undefined): number[] | null {
  if (mons.length !== 6) return null;
  const cands = mons.map(m => candidates(ix, m.species, m.item ?? '', itemShareOf?.(toID(m.species)), m.moves ?? []));
  if (cands.some(c => !c.length)) return null;
  const chosen: PoolSet[] = [];
  let tries = 0;
  const rec = (i: number): boolean => {
    if (++tries > 5000) return false;
    if (i === 6) return legalTeam(ix.pool, chosen.map(s => s.id));
    for (const s of cands[i]) {
      if (chosen.some(t => t.num === s.num || (toID(t.item) && toID(t.item) === toID(s.item)))) continue;
      if (s.mega && chosen.filter(t => t.mega).length >= 2) continue;
      chosen.push(s);
      if (rec(i + 1)) return true;
      chosen.pop();
    }
    return false;
  };
  return rec(0) ? chosen.map(s => s.id) : null;
}

/**
 * ゲーム内データの「一緒に使われる上位10匹」から構築を作る。
 * 最初の1匹を使われ方の割合で引き、そのあとは、今いるポケモンの「一緒に使われる」に出てくる種族を、
 * 出てくる回数×使われ方の割合の重みで引いて足す。6匹になったら型に当てはめる。
 */
export function teamFromTeammates(ix: PoolIndex, share: Map<string, number>, mates: Map<string, string[]>, rand: () => number,
  itemShareOf?: (species: string) => Map<string, number> | undefined, first?: { species: string; item?: string; moves?: string[] }): number[] | null {
  const draw = (w: Map<string, number>) => {
    let tot = 0; for (const v of w.values()) tot += v;
    let u = rand() * tot;
    for (const [k, v] of w) { u -= v; if (u <= 0) return k; }
    return [...w.keys()].pop()!;
  };
  const known = new Map([...share].filter(([k]) => ix.bySpecies.has(k)));
  if (!known.size) return null;
  // first があれば、1匹目はそのポケモンに決める（手で入れた流行りのポケモン。EV-10）
  const firstId = first ? toID(first.species) : '';
  if (first && !ix.bySpecies.has(firstId)) return null;
  for (let attempt = 0; attempt < 20; attempt++) {
    const team = [firstId || draw(known)];
    while (team.length < 6) {
      const w = new Map<string, number>();
      for (const s of team) for (const m of mates.get(s) ?? []) {
        const id = toID(m);
        if (team.includes(id) || !known.has(id)) continue;
        w.set(id, (w.get(id) ?? 0) + known.get(id)!);
      }
      // 一緒に使われる候補がなくなったら、使われ方の割合で引く
      const pool = w.size ? w : new Map([...known].filter(([k]) => !team.includes(k)));
      team.push(draw(pool));
    }
    const ids = assemble(ix, team.map((species, k) => k === 0 && first ? { species, item: first.item, moves: first.moves } : { species }), itemShareOf);
    if (ids) return ids;
  }
  return null;
}

/** 構築の同じかどうか：型の番号を並べ替えた文字列 */
export const teamKey = (ids: number[]) => [...ids].sort((a, b) => a - b).join(',');
