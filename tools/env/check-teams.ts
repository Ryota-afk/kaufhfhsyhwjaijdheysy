// 構築の集まり（data/env/teams.json）が、全部 Showdown の今の形式の検査（構築全体）を通るかを確かめる（docs/plan.md EV-2）。
// 使い方：npx tsx tools/env/check-teams.ts
import { readFileSync } from 'node:fs';
import { loadShowdown, FORMAT } from '../showdown/load.ts';

const PS = loadShowdown();
const validator = PS.TeamValidator.get(FORMAT);
const IVS = { hp: 31, atk: 31, def: 31, spa: 31, spd: 31, spe: 31 };
const pool = JSON.parse(readFileSync('data/meta/pool.json', 'utf8')).sets;
const { teams } = JSON.parse(readFileSync('data/env/teams.json', 'utf8'));
let bad = 0;
for (const t of teams) {
  // 画像から読んだ型をそのまま持つ構築（mons、EV-9b）は、その型で確かめる
  const sets = (t.mons ?? t.ids.map((id: number) => pool[id])).map((s: any) => { return { name: '', species: s.species, item: s.item, ability: s.ability, nature: s.nature, evs: s.evs, ivs: IVS, moves: s.moves, level: 50 }; });
  const err = validator.validateTeam(sets as any);
  if (err) { bad++; if (bad <= 5) console.log(t.src, t.ref, err.slice(0, 3).join(' / ')); }
}
console.log(`${FORMAT}：${teams.length}構築のうち、検査を通らない ${bad}`);
if (bad) process.exit(1);
