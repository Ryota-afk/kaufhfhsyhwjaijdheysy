// 強い構築を探す仕組み（docs/plan.md の MT）の部品：候補の型（data/meta/pool.json）から構築と選出を作る。
// 決まり（Showdown の形式の検査と同じもの）：同じ種族（図鑑の番号）は1匹まで、同じ持ち物は1つまで。
// 構築のメガストーン持ちは1〜2匹（M-7 の記事の基本選出はメガ1匹が28/28、構築にはメガ2匹のものもある）。
// 選出は、メガストーン持ちがちょうど1匹の3匹（src/select/table.ts の allowedRows と同じ決まり）。
export interface PoolSet { id: number; species: string; item: string; ability: string; nature: string; evs: any; moves: string[]; mega: boolean; num: number; w: number }
const toID = (s: string) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

/** でたらめな構築（型の番号6つ）。作れなければ null */
export function randomTeam(pool: PoolSet[], rand: () => number, megaCount = rand() < 0.5 ? 1 : 2): number[] | null {
  const megas = pool.filter(s => s.mega), others = pool.filter(s => !s.mega);
  for (let tries = 0; tries < 50; tries++) {
    const team: PoolSet[] = [];
    const ok = (s: PoolSet) => !team.some(t => t.num === s.num || (toID(t.item) && toID(t.item) === toID(s.item)));
    const pick = (from: PoolSet[]) => { for (let k = 0; k < 40; k++) { const s = from[Math.floor(rand() * from.length)]; if (ok(s)) { team.push(s); return true; } } return false; };
    let fine = true;
    for (let i = 0; i < megaCount && fine; i++) fine = pick(megas);
    while (fine && team.length < 6) fine = pick(others);
    if (fine) return team.map(s => s.id);
  }
  return null;
}

/** 構築の中で選べる選出（表の行・列の番号 0〜59、src/select/cell.ts の pickOf）：メガストーン持ちがちょうど1匹。いなければ全部 */
export function legalPicks(pool: PoolSet[], team: number[]): number[] {
  const megas = team.map((id, i) => (pool[id].mega ? i : -1)).filter(i => i >= 0);
  const out: number[] = [];
  let k = 0;
  for (let a = 0; a < 6; a++) for (let b = a + 1; b < 6; b++) for (let c = b + 1; c < 6; c++) {
    const n = [a, b, c].filter(i => megas.includes(i)).length;
    for (let li = 0; li < 3; li++, k++) if (!megas.length || n === 1) out.push(k);
  }
  return out;
}
