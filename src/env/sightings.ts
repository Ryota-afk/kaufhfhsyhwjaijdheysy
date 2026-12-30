// 手で入れた「見かけた構築・流行っているポケモン」（docs/plan.md の EV-10）。サイトの「環境の入力」の画面が data/env/sightings/<id>.json に書く。
// 使い方（tools/env/teams.ts と tools/env/evolve.ts）：
//   構築（6匹）：その6匹を構築の集まりに足す（最初の重みは対戦記録の相手と同じ1）。6匹の種族の使われ方を、少なくとも順位 TEAM_RANK 位の割合まで上げる
//   ポケモン1匹：そのポケモンを含む構築を MON_TEAMS 個作って集まりに足す。そのポケモンの使われ方を、少なくとも順位 MON_RANK 位の割合まで上げる
//   どちらも、入れた日から SIGHT_DAYS 日だけ使う（古い流行りを引きずらないため）。
// 上げる先の順位（20位・50位）と日数（14日）は、確かめた値ではなく決めた値。docs/plan.md の EV-10 に書いてある。
import { rankShare, type RankTable } from './usage.ts';

/** ability・evs・nature は、画像から読んだときだけ入る（tools/env/ocr_team.py） */
export interface SightingMon { species: string; item?: string; moves?: string[]; ability?: string; evs?: Record<string, number>; nature?: string }
export interface Sighting {
  id: string;
  /** 入れた日（YYYY-MM-DD、日本時間） */
  date: string;
  kind: 'team' | 'mon';
  mons: SightingMon[];
  /** 見かけた場所の URL（あれば）。文章は入れない */
  url?: string;
}

export const SIGHT_DAYS = 14, MON_RANK = 20, TEAM_RANK = 50, MON_TEAMS = 10;

const toID = (s: string) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

/** 入った値が Sighting の形かを確かめる。違えば理由を返す */
export function checkSighting(x: any): string | null {
  if (!x || typeof x !== 'object') return '形が違います';
  if (x.kind !== 'team' && x.kind !== 'mon') return '種類（構築かポケモン1匹か）がありません';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(x.date))) return '日付がありません';
  if (!Array.isArray(x.mons)) return 'ポケモンがありません';
  if (x.kind === 'team' && x.mons.length !== 6) return '構築は6匹が要ります';
  if (x.kind === 'mon' && x.mons.length !== 1) return 'ポケモン1匹のときは1匹だけです';
  if (x.mons.some((m: any) => !m || !toID(m.species))) return '名前のないポケモンがあります';
  const ids = x.mons.map((m: any) => toID(m.species));
  if (new Set(ids).size !== ids.length) return '同じポケモンが2匹います';
  return null;
}

/** 今日から数えて SIGHT_DAYS 日以内か */
export function isRecent(s: Sighting, today: string): boolean {
  const d = (Date.parse(today) - Date.parse(s.date)) / 86400000;
  return d >= 0 && d < SIGHT_DAYS;
}

/** 種族の使われ方 u（種族 id → 割合）を、最近の手入力で上げる。上げた種族 id → [前, 後] を返す */
export function boostUsage(u: Map<string, number>, sightings: Sighting[], table: RankTable, today: string): Map<string, [number, number]> {
  const changed = new Map<string, [number, number]>();
  for (const s of sightings) {
    if (!isRecent(s, today)) continue;
    const floor = rankShare(s.kind === 'mon' ? MON_RANK : TEAM_RANK, table);
    for (const m of s.mons) {
      const id = toID(m.species), before = u.get(id) ?? 0;
      if (before >= floor) continue;
      u.set(id, floor);
      changed.set(id, [changed.get(id)?.[0] ?? before, floor]);
    }
  }
  return changed;
}
