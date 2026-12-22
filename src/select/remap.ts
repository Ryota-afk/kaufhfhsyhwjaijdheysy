// パーティの一部を変えたときに、選出の表の試合のうち、型が変わっていないポケモンだけでできた組（行）を残す。
// 行の番号は「3匹の組×先発」（src/select/cell.ts の pickOf）。並びが変わっても、同じ型のポケモンの組なら同じ試合として使える。
// 相手の列は変わらないので、残す行は60列をそのまま写す。変わったポケモンを含む行は0にする（新しく試合を打つ）。
import { partyKey } from './key.ts';
import { pickOf, indexOf } from './cell.ts';
import { SIZE, type TableStats } from './table.ts';

/** 1匹ずつの型の目印（表に残し、後でパーティを変えたときに、どのポケモンが同じかを調べる）。 */
export const monKeys = (mons: any[]): string[] => mons.map(m => partyKey([m]));

/** 前のパーティの各枠が、新しいパーティのどの枠と同じ型か（ないときは -1）。 */
export function slotMap(oldKeys: string[], newKeys: string[]): number[] {
  const used = new Set<number>();
  return oldKeys.map(k => {
    const j = newKeys.findIndex((x, i) => x === k && !used.has(i));
    if (j >= 0) used.add(j);
    return j;
  });
}

/** 前の表の試合を、新しいパーティの行の番号に写す。rows は残した行（新しい番号）。 */
export function remapStats(st: TableStats, map: number[]): TableStats & { rows: number[] } {
  const n = new Array(SIZE * SIZE).fill(0), w = new Array(SIZE * SIZE).fill(0), rows: number[] = [];
  for (let r = 0; r < SIZE; r++) {
    const { trio, lead } = pickOf(r);
    if (trio.some(i => map[i] < 0)) continue;
    const nr = indexOf(trio.map(i => map[i]), map[lead]);
    let any = false;
    for (let c = 0; c < SIZE; c++) { n[nr * SIZE + c] = st.n[r * SIZE + c]; w[nr * SIZE + c] = st.w[r * SIZE + c]; if (st.n[r * SIZE + c] > 0) any = true; }
    if (any) rows.push(nr);
  }
  return { n, w, rows: rows.sort((a, b) => a - b) };
}

/** 2つの表の試合を足す（同じパーティ・同じ相手・同じ AI の試合どうし）。 */
export function addStats(a: TableStats, b: TableStats): TableStats {
  return { n: a.n.map((x, k) => x + b.n[k]), w: a.w.map((x, k) => x + b.w[k]) };
}

/** 引き継ぎの形（ファイルに書く形）：残した行だけを持つ。 */
export interface Carry { from: string; to: string; map: number[]; ai: any; rows: number[]; n: number[][]; w: number[][]; source?: string }
export function packCarry(st: TableStats & { rows: number[] }, from: string, to: string, map: number[], ai: any, source?: string): Carry {
  return { from, to, map, ai, rows: st.rows, n: st.rows.map(r => st.n.slice(r * SIZE, r * SIZE + SIZE)), w: st.rows.map(r => st.w.slice(r * SIZE, r * SIZE + SIZE)), ...(source ? { source } : {}) };
}
export function unpackCarry(c: Carry): TableStats {
  const n = new Array(SIZE * SIZE).fill(0), w = new Array(SIZE * SIZE).fill(0);
  c.rows.forEach((r, i) => { for (let col = 0; col < SIZE; col++) { n[r * SIZE + col] = c.n[i][col]; w[r * SIZE + col] = c.w[i][col]; } });
  return { n, w };
}

/** 相手の並びを、表に書いてある種族の並びにそろえる添字（items の何番目を、表の何番目に置くか）。同じ6匹でなければ null。
 *  同じ6匹でも並びの違う構築が、同じ表の番号になる（番号は型の番号を並べ替えて作る）。並びを無視して試合を足すと、列の意味がずれる */
export function alignOrder(species: string[], tableSpecies: string[]): number[] | null {
  if (species.length !== tableSpecies.length) return null;
  const left = species.map((s, i) => ({ s, i })), out: number[] = [];
  for (const t of tableSpecies) { const k = left.findIndex(x => x.s === t); if (k < 0) return null; out.push(left.splice(k, 1)[0].i); }
  return out;
}

/** 相手の列を並べ替える：order[j] は、新しい並びの j 番目が元の並びの何番目か */
export function permuteCols(st: TableStats, order: number[]): TableStats {
  const n = new Array(SIZE * SIZE).fill(0), w = new Array(SIZE * SIZE).fill(0);
  for (let c = 0; c < SIZE; c++) {
    const { trio, lead } = pickOf(c), oc = indexOf(trio.map(j => order[j]), order[lead]);
    for (let r = 0; r < SIZE; r++) { n[r * SIZE + c] = st.n[r * SIZE + oc]; w[r * SIZE + c] = st.w[r * SIZE + oc]; }
  }
  return { n, w };
}
