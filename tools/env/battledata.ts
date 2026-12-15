// ゲーム内の「バトルデータ」の取り込み（docs/plan.md EV-1、規約は docs/season-import.md の EV-0）。
// 出どころ：Pokémon Champions Battle Data（https://championsbattledata.com/ 、非公式）。出典の表示が必要。
// 規約で「ずっと残る写し」は不可なので、取った生のデータはリポジトリに入れず、作業用の置き場（.cache/、git に入れない）にだけ置く。
// リポジトリに入れるのは、こちらで計算した種族の使われ方の見積もり（data/env/usage.json）だけ。
// 使い方：npx tsx tools/env/battledata.ts [--top 150]
//   1日1回：シングルの今のシーズンの順位（1回）と、上位 top 種族の型の割合（種族ごとに1回、間を0.3秒あける）を取る。
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { rankShare, type RankTable } from '../../src/env/usage.ts';

const BASE = 'https://championsbattledata.com';
export const ATTRIBUTION = 'Battle data provided by Pokémon Champions Battle Data (https://championsbattledata.com/)';
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function getJson(url: string, tries = 4): Promise<any> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { headers: { 'user-agent': 'champions-sensyutsu (personal, non-commercial)' } });
      if (res.ok) return await res.json();
      last = new Error(`${res.status} ${url}`);
      if (res.status === 404) break;
    } catch (e) { last = e; }
    await sleep(2000 * (i + 1));
  }
  throw last;
}

export interface RankRow { position: number; showdownId: string; name: string }

/** シングルの順位。season は 'Current' か 'M9' 等。 */
export async function fetchRankings(season = 'Current'): Promise<RankRow[]> {
  const d = await getJson(`${BASE}/api/rankings?format=Singles&season=${encodeURIComponent(season)}`);
  return d.rankings.map((r: any) => ({ position: r.position, showdownId: r.showdownId, name: r.name }));
}

/** 今のシーズンの名前（'M9' 等）。順位の答えの seasons の並び（['Current','M9','M8',…]）の2番目。 */
export async function currentSeason(): Promise<string> {
  const d = await getJson(`${BASE}/api/rankings?format=Singles&limit=1`);
  return (d.seasons as string[]).find(s => s !== 'Current') ?? 'Current';
}

export interface SetRows { id: string; items: [string, number][]; moves: [string, number][]; abilities: [string, number][]; natures: [string, number][]; spreads: [number[], number][]; teammates: string[] }

/** 1種族の型の割合（今のシーズン）。％は0〜1に直す。 */
export async function fetchSets(id: string): Promise<SetRows> {
  const d = await getJson(`${BASE}/api/battle/Singles/${encodeURIComponent(id)}`);
  const out: SetRows = { id, items: [], moves: [], abilities: [], natures: [], spreads: [], teammates: [] };
  for (const r of d.rows ?? []) {
    const p = Number(r.percentage_value ?? 0) / 100;
    switch (r.category) {
      case 'held_item': out.items.push([r.name, p]); break;
      case 'move': out.moves.push([r.name, p]); break;
      case 'ability': out.abilities.push([r.name, p]); break;
      case 'stat_alignment': out.natures.push([r.name, p]); break;
      case 'stat_points': out.spreads.push([[r.hp_points, r.attack_points, r.defense_points, r.sp_atk_points, r.sp_def_points, r.speed_points].map(Number), p]); break;
      case 'teammate': out.teammates.push(String(r.name)); break;
    }
  }
  return out;
}

async function main() {
  const args = process.argv.slice(2);
  const top = Number(args[args.indexOf('--top') + 1]) || 150;
  const fitFile = 'data/env/rank-fit.json';
  if (!existsSync(fitFile)) throw new Error(`${fitFile} がありません。先に tools/env/fit-rank.ts を動かしてください`);
  const table: RankTable = { share: JSON.parse(readFileSync(fitFile, 'utf8')).share };
  const season = await currentSeason();
  const ranks = await fetchRankings('Current');
  const date = new Date().toISOString().slice(0, 10);
  // 生のデータは作業用の置き場にだけ置く（同じ回の後の手順と、次の回の比べで使う）
  const cacheDir = `.cache/env/battledata/${date}`;
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(`${cacheDir}/rankings.json`, JSON.stringify({ season, ranks }));
  const sets: SetRows[] = [];
  for (const r of ranks.slice(0, top)) {
    try { sets.push(await fetchSets(r.showdownId)); } catch (e) { console.error(`取れなかった：${r.showdownId}：${(e as Error).message}`); }
    await sleep(300);
  }
  writeFileSync(`${cacheDir}/sets.json`, JSON.stringify(sets));
  const n = ranks.length;
  const usage = {
    note: '種族の使われ方（構築に入る割合）の見積もり。ゲーム内の順位を、順位→割合の表（data/env/rank-fit.json）で割合に直した。％はゲームのデータにはなく、見積もり',
    source: ATTRIBUTION,
    date, season, species: n,
    usage: ranks.map(r => ({ id: r.showdownId, rank: r.position, share: Number(rankShare(r.position, table).toFixed(4)) })),
  };
  mkdirSync('data/env', { recursive: true });
  writeFileSync('data/env/usage.json', JSON.stringify(usage, null, 1) + '\n');
  console.log(`シーズン ${season}、${n}種族、型の割合 ${sets.length}種族（${cacheDir}）`);
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch(e => { console.error(e); process.exit(1); });
