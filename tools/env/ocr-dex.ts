// 画像の読み取り（tools/env/ocr_team.py）が、読んだ文字の検算と、ニックネームのついたポケモンの種族の割り出しに使う表を作る（docs/plan.md EV-9b）。
// 今の形式で使える種族ごとに、種族値・タイプ・特性・覚える技と、メガストーン → 種族。.cache/env/ocr-dex.json（リポジトリに入れない）に書く。
// 使い方：npx tsx tools/env/ocr-dex.ts
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { loadShowdown, FORMAT } from '../showdown/load.ts';

const PS = loadShowdown();
const dex = PS.Dex.forFormat(FORMAT);
const pri = JSON.parse(readFileSync('data/priors/sets.json', 'utf8')).species as Record<string, { name: string }>;
const toID = (s: string) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const species: Record<string, any> = {}, megaStone: Record<string, string> = {};
for (const [id, e] of Object.entries(pri)) {
  const s = dex.species.get(e.name);
  if (!s.exists) continue;
  species[id] = { name: s.name, baseId: toID(s.baseSpecies), gender: s.gender ?? '', base: s.baseStats, types: s.types, abilities: Object.values(s.abilities).map(a => toID(a as string)), moves: [...dex.species.getMovePool(s.id)] };
}
for (const it of dex.items.all()) {
  const st = it.megaStone as Record<string, string> | string | undefined;
  if (!st) continue;
  const from = typeof st === 'string' ? toID((it as any).megaEvolves) : toID(Object.keys(st)[0]);
  if (species[from]) megaStone[it.id] = from;
}
const moveType: Record<string, string> = {};
for (const e of Object.values(species)) for (const m of e.moves) moveType[m] ??= dex.moves.get(m).type;
const natures: Record<string, { plus?: string; minus?: string; name: string }> = {};
for (const n of dex.natures.all()) natures[n.id] = { name: n.name, plus: n.plus, minus: n.minus };
mkdirSync('.cache/env', { recursive: true });
writeFileSync('.cache/env/ocr-dex.json', JSON.stringify({ format: FORMAT, species, moveType, megaStone, natures }));
console.log(`種族 ${Object.keys(species).length}、メガストーン ${Object.keys(megaStone).length}、技のない種族 ${Object.values(species).filter(s => !s.moves.length).length}`);
