// ゲーム内の「バトルデータ」の種族の順位から、種族の使われ方（構築に入る割合）を見積もる（docs/plan.md EV-1）。
// ゲームのデータには種族ごとの％がなく、順位だけがある（championsbattledata.com の API Guide）。
// そこで、過去のシーズンの「ゲーム内の最終順位」と「バトルデータベースの上位構築に入った割合」から、
// 順位ごとの割合の表を作る。順位が下がるほど割合が下がる、という条件だけをつけて合わせる（単調回帰）。
// べき乗の式 c×(r+a)^(-b) も試したが、1位を小さく見積もりすぎた（実際0.49、式0.29。2026-12-15）。

/** 順位ごとの割合の表：share[r-1] が順位 r の割合。 */
export interface RankTable { share: number[] }

/** 順位 r（1から）の割合。表より下の順位は、表の最後の値。 */
export function rankShare(r: number, t: RankTable): number {
  if (!t.share.length) return 0;
  return t.share[Math.min(r, t.share.length) - 1];
}

/** 値の並び y を、重み w で、前から後ろへ下がっていく（増えない）並びに合わせる（隣どうしを平均でまとめる方法）。 */
export function isotonicDecreasing(y: number[], w: number[] = y.map(() => 1)): number[] {
  const blocks: { v: number; w: number; n: number }[] = [];
  for (let i = 0; i < y.length; i++) {
    blocks.push({ v: y[i], w: w[i], n: 1 });
    while (blocks.length > 1 && blocks[blocks.length - 2].v < blocks[blocks.length - 1].v) {
      const b = blocks.pop()!, a = blocks.pop()!;
      blocks.push({ v: (a.v * a.w + b.v * b.w) / (a.w + b.w), w: a.w + b.w, n: a.n + b.n });
    }
  }
  return blocks.flatMap(b => new Array(b.n).fill(b.v));
}

export interface SeasonRankObs { teams: number; species: number; count: Map<number, number> }

/**
 * 表を作る：シーズンごとに、順位 r の種族が上位構築 teams 個のうち count 個に入った。
 * 順位ごとに、シーズンを構築の数で重みづけして平均し、単調回帰で下がる並びにする。長さは種族の数の最大。
 */
export function fitRankTable(seasons: SeasonRankObs[]): RankTable {
  const n = Math.max(...seasons.map(s => s.species));
  const y: number[] = [], w: number[] = [];
  for (let r = 1; r <= n; r++) {
    let k = 0, t = 0;
    for (const s of seasons) if (r <= s.species) { k += s.count.get(r) ?? 0; t += s.teams; }
    y.push(t ? k / t : 0); w.push(t || 1e-9);
  }
  return { share: isotonicDecreasing(y, w) };
}

/** 順位1〜top の、表の割合と実際の割合の差の絶対値の平均。 */
export function rankMae(t: RankTable, s: SeasonRankObs, top = 50): number {
  let e = 0;
  for (let r = 1; r <= top; r++) e += Math.abs(rankShare(r, t) - (s.count.get(r) ?? 0) / s.teams);
  return e / top;
}
