// 順位→割合の表（src/env/usage.ts）を、過去のシーズンに合わせる（docs/plan.md EV-1）。
// 使うもの：ゲーム内のシーズンの最終順位（championsbattledata.com の /api/rankings、1シーズン1回の取得）と、
// バトルデータベースの上位構築（data/seed/teams_m{n}.json、種族の英語名）。
// 取った順位はリポジトリに入れない（規約：ずっと残る写しは不可）。順位ごとの割合の表と外れだけを data/env/rank-fit.json に書く。
// 使い方：npx tsx tools/env/fit-rank.ts [--if-changed] [シーズンの番号...]（既定は data/seed/teams_m{n}.json があるシーズン全部）
//   --if-changed：data/env/rank-fit.json のシーズンの並びが今と同じなら何もしない（終わったシーズンの順位は変わらないので、取り直さない）
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from 'node:fs';
import { fitRankTable, rankMae, type SeasonRankObs } from '../../src/env/usage.ts';
import { fetchRankings, ATTRIBUTION } from './battledata.ts';

const toID = (s: string) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

async function seasonObs(n: number): Promise<SeasonRankObs & { n: number; missing: number }> {
  const ranks = await fetchRankings(`M${n}`);
  const d = JSON.parse(readFileSync(`data/seed/teams_m${n}.json`, 'utf8'));
  const teams: any[] = Array.isArray(d) ? d : d.teams;
  const pos = new Map(ranks.map(r => [r.showdownId, r.position]));
  const count = new Map<number, number>();
  let missing = 0;
  for (const t of teams) for (const m of t.mons) {
    const p = pos.get(toID(m.species));
    if (p === undefined) { missing++; continue; }
    count.set(p, (count.get(p) ?? 0) + 1);
  }
  return { n, teams: teams.length, species: ranks.length, count, missing };
}

async function main() {
  const args = process.argv.slice(2);
  const given = args.map(Number).filter(Boolean);
  const nums = given.length ? given : readdirSync('data/seed').map(f => /^teams_m(\d+)\.json$/.exec(f)?.[1]).filter(Boolean).map(Number).sort((a, b) => a - b);
  if (args.includes('--if-changed') && existsSync('data/env/rank-fit.json')) {
    const had = JSON.parse(readFileSync('data/env/rank-fit.json', 'utf8')).seasons.map((s: any) => s.season).join(',');
    if (had === nums.map(n => `M-${n}`).join(',')) { console.log(`順位→割合の表は今のまま（${had}）`); return; }
  }
  const seasons = await Promise.all(nums.map(seasonObs));
  const table = fitRankTable(seasons);
  // 外れ：1つのシーズンだけで作った表で、ほかのシーズンを見積もったとき（順位1〜50の割合の差の平均）
  const cross = seasons.flatMap(a => seasons.filter(b => b !== a).map(b => ({ fit: `M-${a.n}`, on: `M-${b.n}`, mae: Number(rankMae(fitRankTable([a]), b).toFixed(4)) })));
  const out = {
    note: `順位ごとの、構築に入る割合の表（share[r-1] が順位 r）。ゲーム内の最終順位（${ATTRIBUTION}）と、バトルデータベースの上位構築に入った割合から、順位が下がるほど割合が下がる条件で合わせた。crossMae は、1シーズンで作った表でほかのシーズンを見積もったときの、順位1〜50の割合の差の平均`,
    fittedAt: new Date().toISOString(),
    seasons: seasons.map(s => ({ season: `M-${s.n}`, teams: s.teams, species: s.species, missing: s.missing })),
    crossMae: cross,
    share: table.share.map(v => Number(v.toFixed(4))),
  };
  mkdirSync('data/env', { recursive: true });
  writeFileSync('data/env/rank-fit.json', JSON.stringify(out) + '\n');
  console.log(JSON.stringify({ ...out, share: out.share.slice(0, 30) }, null, 1));
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch(e => { console.error(e); process.exit(1); });
