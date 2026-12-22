// 選出の表を作る相手（data/env/table-targets.json）を決める（docs/plan.md EV-6b）。tools/env/evolve.ts から使う。
// 多い順の構築に加えて、今の環境の種族のうち表が COVER_K 個に足りない種族を含む構築を、最大 COVER_MAX 構築まで足す（src/env/targets.ts）。
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { chooseTargets, envTableNo } from '../../src/env/targets.ts';
import { partyKey } from '../../src/select/key.ts';
import { TABLE_FAINT } from '../../src/select/cell.ts';
import { monKeys } from '../../src/select/remap.ts';
import type { ExactSet } from '../../src/env/exact.ts';
import { loadCarry, usableStats } from '../select/carry-lib.ts';

export const TABLE_TOP = 200;
// 1種族あたりの表の目安。何個あれば足りるかは測っていない（2026-12-17 の最初の値）。docs/plan.md EV-6b
export const COVER_K = 5;
// 200構築のうち、表の足りない種族のために使ってよい数
export const COVER_MAX = 100;
// 「今の環境の種族」とみなす、構築に入る割合の下限（data/env/state.json の species と同じ）
export const ENV_SPECIES_MIN = 0.005;
// 画像から型まで読めた構築を、使われ方の多い少ないにかかわらず入れる最大の数（新しい順。EV-9b）。確かめた値ではなく決めた値
export const SEEN_MAX = 40;

const toID = (s: string) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

/** 「よく使う」の印があるパーティごとに、今のパーティ・今の作り方で作った表の種族を数える（パーティが複数なら少ないほう）。 */
export function tableCoverage(root = 'data/precomputed'): { cover: Map<string, number>; done: Set<number>; parties: number } {
  const parties = existsSync('data/parties') ? readdirSync('data/parties').filter(f => f.endsWith('.json')).map(f => JSON.parse(readFileSync(`data/parties/${f}`, 'utf8'))).filter((p: any) => p.precompute) : [];
  let cover: Map<string, number> | null = null;
  let done: Set<number> | null = null;
  for (const p of parties) {
    const dir = `${root}/${p.id}`, key = partyKey(p.mons);
    const c = new Map<string, number>(), d = new Set<number>();
    if (existsSync(dir)) for (const f of readdirSync(dir).filter(f => /^((m\d+|meta|env)-)?\d+\.json$/.test(f))) {
      const s = JSON.parse(readFileSync(`${dir}/${f}`, 'utf8'));
      // パーティの一部を変える前の試合を引き継いだ表も数える（tools/select/carry-lib.ts）
      if (!(s.games > 0) || (s.ai?.faint ?? 'random') !== TABLE_FAINT || !usableStats(s, loadCarry(dir, f), key, monKeys(p.mons))) continue;
      for (const sp of new Set<string>(s.team.species.map(toID))) c.set(sp, (c.get(sp) ?? 0) + 1);
      // 終わった表として使い回すのは、今のパーティで作り終えた表だけ（引き継いだ表は、変えたポケモンの行がまだない）
      if (s.team.season === 'env' && s.done && s.partyKey === key) d.add(s.team.rank);
    }
    if (!cover) { cover = c; done = d; continue; }
    for (const k of new Set([...cover.keys(), ...c.keys()])) cover.set(k, Math.min(cover.get(k) ?? 0, c.get(k) ?? 0));
    done = new Set([...done!].filter(x => d.has(x)));
  }
  return { cover: cover ?? new Map(), done: done ?? new Set(), parties: parties.length };
}

export interface EnvTeamLike { ids: number[]; src: string; ref: string; mons?: ExactSet[]; date?: string }
/** 表を作る相手を選ぶ。teams は環境の構築の全部、now・future はその使われ方、species は環境の種族と構築に入る割合。 */
export function makeTableTargets(teams: EnvTeamLike[], speciesOf: (id: number) => string, now: ArrayLike<number>, future: ArrayLike<number>, envSpecies: { id: string; share: number }[], valid: (ids: number[]) => boolean, root = 'data/precomputed') {
  const { cover, done } = tableCoverage(root);
  const env = envSpecies.filter(s => s.share >= ENV_SPECIES_MIN).map(s => s.id);
  const lowBefore = env.filter(s => (cover.get(s) ?? 0) < COVER_K);
  const cands = teams.map((t, i) => ({ key: String(envTableNo(t.ids, t.mons && monKeys(t.mons))), species: t.ids.map(id => toID(speciesOf(id))), weight: Math.max(now[i], future[i]), i }))
    // 型をそのまま持つ構築は、tools/env/teams.ts が構築全体の検査を済ませている
    .filter(c => teams[c.i].mons || valid(teams[c.i].ids));
  const seen = cands.filter(c => teams[c.i].mons).sort((a, b) => (teams[b.i].date ?? '').localeCompare(teams[a.i].date ?? '')).slice(0, SEEN_MAX);
  const r = chooseTargets(cands, cover, env, { total: TABLE_TOP, coverMax: COVER_MAX, k: COVER_K, tabled: new Set([...done].map(String)) }, seen);
  const list = r.chosen.map(c => ({ ids: teams[c.i].ids, ...(teams[c.i].mons ? { mons: teams[c.i].mons, date: teams[c.i].date } : {}), species: teams[c.i].ids.map(speciesOf), src: teams[c.i].src, ref: teams[c.i].ref, now: Number(now[c.i].toFixed(6)), future: Number(future[c.i].toFixed(6)), why: c.why }));
  return {
    teams: list,
    cover: { k: COVER_K, coverMax: COVER_MAX, envSpecies: env.length, lowBefore, short: r.short, uncovered: r.uncovered, picks: list.filter(t => t.why === 'cover').length, seen: list.filter(t => t.why === 'seen').length },
  };
}
