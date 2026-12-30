// 選出の表を作る相手の選び方（docs/plan.md EV-6b）。
// 相性の式（src/select/model.ts）は「こちらの各ポケモン × 相手の種族」の足し算なので、表に一度も出ていない種族は見積もりに入らない（項が0）。
// そこで、今の環境で使われる多い順の構築だけでなく、表の少ない種族を含む構築を優先して足す。
//   1. まず、多い順に (total - coverMax) 構築を取る（これまでどおり）。
//   2. 次に、今の環境の種族のうち、表が k 個に足りない種族を多く含む構築を、最大 coverMax 構築まで1つずつ足す。
//      足すたびに、その構築の種族の表の数を1ずつ増やして数え直す。足りない分が同じなら、使われ方の多い構築を先にする。
//   0. 画像から型まで読めた、実際に使われている構築（seen。新しい順に最大 SEEN_MAX）は、使われ方の多い少ないにかかわらず先に入れる（EV-9b）。1 はその分だけ減らす。
//   3. 足りない種族がなくなって coverMax に余りが出たら、多い順の続きで埋める。
// 環境の種族なのに、どの候補の構築にも入っていない種族は uncovered として返す（表を作る手がない）。

export interface TargetCand { key: string; species: string[]; weight: number }
export type Why = 'seen' | 'weight' | 'cover';
export interface TargetResult<T extends TargetCand> {
  chosen: (T & { why: Why })[];
  coverAfter: Record<string, number>;   // 選んだ相手の表が全部できたときの、環境の種族ごとの表の数
  short: string[];                      // それでも k 個に足りない環境の種族
  uncovered: string[];                  // どの候補にも入っていない環境の種族
}

export function chooseTargets<T extends TargetCand>(cands: T[], cover: Map<string, number>, envSpecies: string[], opt: { total: number; coverMax: number; k: number; tabled?: Set<string> }, seen: T[] = []): TargetResult<T> {
  const tabled = opt.tabled ?? new Set<string>();
  const cov = new Map(cover);
  const env = new Set(envSpecies);
  const byWeight = [...cands].sort((a, b) => b.weight - a.weight || a.key.localeCompare(b.key));
  const chosen: (T & { why: Why })[] = [];
  const used = new Set<string>();
  const add = (c: T, why: Why) => {
    chosen.push({ ...c, why }); used.add(c.key);
    // すでに表がある構築は、表の数に入っている（cover に数えてある）ので足さない
    if (!tabled.has(c.key)) for (const s of new Set(c.species)) cov.set(s, (cov.get(s) ?? 0) + 1);
  };
  for (const c of seen) if (!used.has(c.key)) add(c, 'seen');
  for (const c of byWeight) { if (chosen.length >= opt.total - opt.coverMax) break; if (!used.has(c.key)) add(c, 'weight'); }
  const gain = (c: T) => { let g = 0; for (const s of new Set(c.species)) if (env.has(s) && (cov.get(s) ?? 0) < opt.k) g++; return g; };
  let picks = 0;
  while (picks < opt.coverMax && chosen.length < opt.total) {
    let best: T | null = null, bg = 0;
    for (const c of byWeight) {
      if (used.has(c.key) || tabled.has(c.key)) continue;
      const g = gain(c);
      if (g > bg) { best = c; bg = g; }   // 同じ分なら byWeight の先（使われ方の多い構築）が残る
    }
    if (!best) break;
    add(best, 'cover'); picks++;
  }
  for (const c of byWeight) { if (chosen.length >= opt.total) break; if (!used.has(c.key)) add(c, 'weight'); }
  const inCands = new Set(cands.flatMap(c => c.species));
  const coverAfter: Record<string, number> = {};
  for (const s of envSpecies) coverAfter[s] = cov.get(s) ?? 0;
  return {
    chosen, coverAfter,
    short: envSpecies.filter(s => (cov.get(s) ?? 0) < opt.k && inCands.has(s)),
    uncovered: envSpecies.filter(s => !inCands.has(s)),
  };
}

/**
 * 環境の構築の表の番号（表のファイル env-<番号>.json）。型の番号の並びから作るので、日をまたいでも同じ構築は同じ番号。
 * keys：画像から読んだ型をそのまま使う構築の、1匹ずつの目印（src/select/remap.ts の monKeys）。あればこちらから作る（一覧の型の構築とは別の表になる）。
 */
export function envTableNo(ids: number[], keys?: string[]): number {
  let h = 2166136261;
  for (const c of (keys ? [...keys].sort() : [...ids].sort((a, b) => a - b)).join(',')) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619) >>> 0; }
  return h % 1000000000;
}
