// 強い構築を探す仕組み（docs/plan.md の MT-2）の記録：data/meta/search/state.json。
// iter：次に行う回の番号。population：構築の集まり（型の番号6つ）。history：回ごとの結果。done：終わった理由（終わっていなければなし）。
// ファイルがなければ、決まった種で作ったでたらめな構築4つから始める（どの分担で読んでも同じ中身になる）。
import { readFileSync, existsSync } from 'node:fs';
import { randomTeam, type PoolSet } from '../../src/meta/team.ts';

export const STATE = 'data/meta/search/state.json';
export interface Member { team: number[]; iter: number; rate?: number; games?: number }
export interface State { iter: number; population: Member[]; history: any[]; weights?: number[]; startedAt?: string; done?: string }

export function readState(pool: PoolSet[]): State {
  if (existsSync(STATE)) return JSON.parse(readFileSync(STATE, 'utf8'));
  let st = 20261205; const rand = () => { st = (st * 1664525 + 1013904223) >>> 0; return st / 4294967296; };
  const population: Member[] = [];
  while (population.length < 4) { const t = randomTeam(pool, rand); if (t) population.push({ team: t, iter: -1 }); }
  return { iter: 0, population, history: [] };
}
