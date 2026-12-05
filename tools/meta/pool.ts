// 強い構築を探す仕組み（docs/plan.md の MT）の部品：候補の型の一覧を作る。
// 型の候補（data/priors/sets.json）から、種族ごとに重い順に最大3個（持ち物と技4つが同じものは1つ）を取り、
// 今の形式（data/season/current.json の format）で使えるものだけを data/meta/pool.json に書く。
// 使い方：npx tsx tools/meta/pool.ts
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { loadShowdown, FORMAT } from '../showdown/load.ts';
import { likelySet } from '../../src/select/likely.ts';

const PS = loadShowdown();
const dex = PS.Dex.forFormat(FORMAT);
const validator = PS.TeamValidator.get(FORMAT);
const IVS = { hp: 31, atk: 31, def: 31, spa: 31, spd: 31, spe: 31 };
const pri = JSON.parse(readFileSync('data/priors/sets.json', 'utf8'));
const toID = (s: string) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

export interface PoolSet { id: number; species: string; item: string; ability: string; nature: string; evs: any; moves: string[]; mega: boolean; num: number; w: number }
const out: PoolSet[] = [];
let rejected = 0;
for (const [, e] of Object.entries<any>(pri.species)) {
  const cands: { k: string; s: any; w: number }[] = [];
  for (const s of [...(e.seed ?? [])].sort((a: any, b: any) => b.w - a.w)) {
    const k = toID(s.item) + '|' + s.moves.map(toID).sort().join();
    if (!cands.some(c => c.k === k)) cands.push({ k, s, w: s.w });
  }
  if (!cands.length) { const l = likelySet(e); if (l) cands.push({ k: 'g', s: l, w: 1 }); }
  const total = cands.slice(0, 3).reduce((a, c) => a + c.w, 0) || 1;
  for (const c of cands.slice(0, 3)) {
    const set = { name: '', species: e.name, item: c.s.item, ability: c.s.ability, nature: c.s.nature, evs: c.s.evs, ivs: IVS, moves: c.s.moves, level: 50 };
    if (validator.validateSet(set as any, {})) { rejected++; continue; }
    const sp = dex.species.get(e.name);
    out.push({ id: out.length, species: e.name, item: c.s.item, ability: c.s.ability, nature: c.s.nature, evs: c.s.evs, moves: c.s.moves, mega: !!dex.items.get(c.s.item).megaStone, num: sp.num, w: Math.round((c.w / total) * 1000) / 1000 });
  }
}
mkdirSync('data/meta', { recursive: true });
writeFileSync('data/meta/pool.json', JSON.stringify({ format: FORMAT, madeAt: new Date().toISOString(), note: '型の候補（data/priors/sets.json）から種族ごとに最大3個。w は同じ種族の中での重み', sets: out }));
console.log(`候補の型 ${out.length}（種族 ${new Set(out.map(s => s.num)).size}、メガストーン ${out.filter(s => s.mega).length}）、使えないので外した ${rejected}`);
