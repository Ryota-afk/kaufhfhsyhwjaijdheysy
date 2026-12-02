// M-D で増えたポケモン・持ち物を照合に入れるための構築を作る（2026-12-02）。
// 型の候補（data/priors/sets.json）から、M-D で増えた種族（M-C の形式で使えない種族）の型と、M-C で禁止だった持ち物を持つ型を作り、
// 6匹ずつの構築にする（同じ持ち物は1構築1つ、メガストーンは1構築1つ）。出力：.build/md-teams.json
// 使い方：npx tsx tools/compare/md-teams.ts [構築の数=60] [種=1]
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { loadShowdown, FORMAT } from '../showdown/load.ts';
import { LEGACY_FORMAT } from '../../src/format.ts';

const [N, SEED] = [60, 1].map((d, i) => Number(process.argv[2 + i] ?? d));
const PS = loadShowdown();
const dex = PS.Dex.forFormat(FORMAT);
const validator = PS.TeamValidator.get(FORMAT);
const priors = JSON.parse(readFileSync('data/priors/sets.json', 'utf8'));
const toID = (s: string) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
let st = SEED * 7919 + 1; const rand = () => { st = (st * 16807) % 2147483647; return st / 2147483647; };
const pick = <T,>(xs: T[]) => xs[Math.floor(rand() * xs.length)];
// 重み（w）どおりに1つ選ぶ（重み0のものは選ばない）
const pickW = <T extends { w: number },>(xs: T[]) => { const tot = xs.reduce((a, x) => a + x.w, 0); let r = rand() * tot; for (const x of xs) { r -= x.w; if (r <= 0 && x.w > 0) return x; } return xs.filter(x => x.w > 0).pop() ?? xs[0]; };
const IVS = { hp: 31, atk: 31, def: 31, spa: 31, spd: 31, spe: 31 };
const legacyBans = new Set<string>(PS.Dex.formats.get(LEGACY_FORMAT).banlist.map(toID));

// 1匹の型：候補の役割を1つ選び、技は候補から4つ、持ち物・配分は候補から1つ
function setFor(id: string, item?: string) {
  const e = priors.species[id]; const g = pick(e.generic as any[]);
  const pool = [...g.pool]; const moves: string[] = [];
  while (moves.length < 4 && pool.length) moves.push(pool.splice(Math.floor(rand() * pool.length), 1)[0]);
  const sp = pickW(g.spreads as any[]);
  return { name: '', species: e.name, item: item ?? pickW(g.items as any[]).item, ability: pick(g.abilities as string[]), nature: sp.nature, evs: sp.evs, moves, level: 50, ivs: IVS };
}
// M-D で増えた種族（data/season/md-new.json。古い Showdown と比べた差。今の Showdown では M-C の形式でも種族の検査は同じなので、検査では見分けられない）
const newSpecies: string[] = JSON.parse(readFileSync('data/season/md-new.json', 'utf8')).species.filter((id: string) => priors.species[id]);
const newItems = [...legacyBans].filter(k => { const it = dex.items.get(k); return it.exists && !it.isNonstandard && !it.megaStone; });
const oldSpecies = Object.keys(priors.species).filter(id => !newSpecies.includes(id));
const withNewItem = oldSpecies.filter(id => priors.species[id].generic.length === 1 && priors.species[id].generic[0].items.some((x: any) => newItems.includes(toID(x.item))));
console.log(`M-D で増えた種族 ${newSpecies.length}：${newSpecies.join('、')}`);
console.log(`M-C で禁止だった持ち物 ${newItems.length}：${newItems.join('、')}`);
const teams: any[] = []; let tries = 0, bad = 0;
while (teams.length < N && tries++ < N * 50) {
  const mons: any[] = [];
  const used = new Set<string>();
  // 3匹は M-D で増えた種族、1匹は M-C で禁止だった持ち物、残りはほかの種族
  for (let k = 0; k < 6; k++) {
    const id = k < 3 ? pick(newSpecies) : k === 3 ? pick(withNewItem) : pick(oldSpecies);
    if (mons.some(m => toID(m.species) === id)) { k--; continue; }
    // 4匹目は、型の候補に入っている「M-C で禁止だった持ち物」を持たせる（本当の型が候補の中にあるように）
    const m = setFor(id, k === 3 ? pick(priors.species[id].generic.flatMap((g: any) => g.items.map((x: any) => x.item)).filter((it: string) => newItems.includes(toID(it)))) : undefined);
    mons.push(m);
  }
  // 同じ持ち物・メガストーン2つは選び直す
  const items = mons.map(m => toID(m.item));
  if (new Set(items).size < 6 || items.filter(i => dex.items.get(i).megaStone).length > 1) continue;
  const problems = validator.validateTeam(mons);
  if (problems) { bad++; continue; }
  teams.push({ rank: 10000 + teams.length, mons: mons.map(({ name, level, ivs, ...m }) => m) });
}
mkdirSync('.build', { recursive: true });
writeFileSync('.build/md-teams.json', JSON.stringify(teams, null, 1));
const cnt = (f: (m: any) => boolean) => teams.reduce((a, t) => a + t.mons.filter(f).length, 0);
console.log(`構築 ${teams.length}（検査を通らず作り直し ${bad}）。M-D で増えた種族の型 ${cnt(m => newSpecies.includes(toID(m.species)))}、M-C で禁止だった持ち物 ${cnt(m => newItems.includes(toID(m.item)))}、メガストーン ${cnt(m => !!dex.items.get(m.item).megaStone)}`);
