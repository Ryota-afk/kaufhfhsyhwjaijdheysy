// 環境を回す仕組みの道具で共通に使う読み込み（docs/plan.md EV-3〜EV-6）。
import { readFileSync } from 'node:fs';
import type { PoolSet } from '../../src/meta/team.ts';
import type { RankTable } from '../../src/env/usage.ts';
import type { ExactSet } from '../../src/env/exact.ts';

const toID = (s: string) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

/** mons・date：画像から読んだ型をそのまま持つ構築だけ（EV-9b）。ids はそのときも、相性の式で見積もるための近い型の番号 */
export interface EnvTeam { src: string; ref: string; ids: number[]; mons?: ExactSet[]; date?: string }

/**
 * 構築の最初の重み p0：上位構築は新しいシーズンほど重く（1シーズン古いごとに半分）、
 * ゲーム内データから作った構築・対戦記録の相手は1、裏の計算で見つけた構築と環境を回す仕組みが足した構築は0.2。
 */
export function priorWeight(t: EnvTeam, latestDb: number): number {
  if (t.src === 'db') { const n = Number(/^M-(\d+)/.exec(t.ref)?.[1] ?? 0); return Math.pow(0.5, Math.max(0, latestDb - n)); }
  if (t.src === 'meta' || t.src === 'br') return 0.2;
  return 1;
}

export function loadEnv() {
  const pool: PoolSet[] = JSON.parse(readFileSync('data/meta/pool.json', 'utf8')).sets;
  const teams: EnvTeam[] = JSON.parse(readFileSync('data/env/teams.json', 'utf8')).teams;
  const species: string[] = [...new Set(pool.map(s => toID(s.species)))].sort();
  const spIndex = new Map(species.map((s, i) => [s, i]));
  const teamSp = teams.map(t => t.ids.map(id => spIndex.get(toID(pool[id].species))!));
  const latestDb = Math.max(0, ...teams.filter(t => t.src === 'db').map(t => Number(/^M-(\d+)/.exec(t.ref)?.[1] ?? 0)));
  const w = teams.map(t => priorWeight(t, latestDb));
  const tot = w.reduce((a, b) => a + b, 0);
  const p0 = Float64Array.from(w.map(v => v / tot));
  const rankTable: RankTable = { share: JSON.parse(readFileSync('data/env/rank-fit.json', 'utf8')).share };
  return { pool, teams, species, spIndex, teamSp, p0, rankTable };
}
