// 人の選び方の予測（src/select/human.ts）を学ぶ材料を、記事の選出（data/seed/selections_m7.json）から作る。道具（tools/）からだけ使う。
import { readFileSync } from 'node:fs';
import { loadShowdown, FORMAT } from '../showdown/load.ts';
import { trioDist } from '../../src/infer/bench.ts';
import type { HumanCtx, HumanRow } from '../../src/select/human.ts';

export const toID = (s: string) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const dex = loadShowdown().Dex.forFormat(FORMAT);
export const isMegaItem = (item: string) => !!dex.items.get(item ?? '').megaStone;
const ja = JSON.parse(readFileSync('data/names/ja.json', 'utf8'));
const jaToId = new Map<string, string>(Object.entries(ja.species as Record<string, string>).map(([id, j]) => [j, id]));
jaToId.set('ロトム', 'rotom'); // 記事では形を書かないことがある。形違いは base でまとめる
export const fromJa = (j: string) => jaToId.get(j) ?? toID(j);

export const ctx: HumanCtx = {
  base: id => { const s = dex.species.get(id); return s?.exists ? toID(s.baseSpecies) : toID(id); },
  types: id => { const s = dex.species.get(id); return s?.exists ? s.types : []; },
  eff: (atk, def) => (dex.getImmunity(atk, def) ? dex.getEffectiveness(atk, def) : -2),
};

/** 型の候補（data/priors/sets.json）での、メガストーン持ちの確率 */
export function megaProb(entry: any): number {
  if (!entry) return 0;
  if (entry.seed?.length) { const t = entry.seed.reduce((a: number, s: any) => a + s.w, 0); return t ? entry.seed.filter((s: any) => isMegaItem(s.item)).reduce((a: number, s: any) => a + s.w, 0) / t : 0; }
  const items = entry.generic?.[0]?.items ?? []; const t = items.reduce((a: number, s: any) => a + s.w, 0);
  return t ? items.filter((s: any) => isMegaItem(s.item)).reduce((a: number, s: any) => a + s.w, 0) / t : 0;
}

export interface ArticleData { rows: (HumanRow & { rank: number; group: string; kind: 'base' | 'cond' })[]; rules: { rank: number; group: string; species: string; bring: string[]; avoid: string[] }[] }

export function articleData(teams: any[], sels: any[]): ArticleData {
  const rows: ArticleData['rows'] = [], rules: ArticleData['rules'] = [];
  for (const sel of sels) {
    const team = teams.find((t: any) => t.rank === sel.rank); if (!team || !sel.has_info || team.mons.length !== 6) continue;
    const sp = team.mons.map((m: any) => toID(m.species)), mega = team.mons.map((m: any) => (isMegaItem(m.item) ? 1 : 0));
    const group = [...sp].sort().join(',');
    const ok = (slots: number[][]) => [...trioDist(slots)].filter(([, v]) => v > 0).map(([k]) => k);
    for (const b of sel.base ?? []) { const k = ok(b.slots); if (k.length && k.length < 20) rows.push({ rank: sel.rank, group, kind: 'base', team: sp, mega, opp: [], ok: k, lead: b.lead ?? null }); }
    for (const c of sel.conditional ?? []) { const k = ok(c.slots); if (k.length && k.length < 20) rows.push({ rank: sel.rank, group, kind: 'cond', team: sp, mega, opp: c.opp_species.map(fromJa), ok: k, lead: c.lead ?? null }); }
    for (const p of sel.per_mon ?? []) if (team.mons[p.mon]) rules.push({ rank: sel.rank, group, species: sp[p.mon], bring: p.bring_when_opp_has.map(fromJa), avoid: p.avoid_when_opp_has.map(fromJa) });
  }
  return { rows, rules };
}
