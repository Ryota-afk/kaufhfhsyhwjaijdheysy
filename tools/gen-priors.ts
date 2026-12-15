// 最初の型の候補（data/priors/sets.json）を作る。
//
// 上位構築に出る種族（seed）：出てきた型をそのまま候補にする（同じ型は重みを足す）。
//   特性が空のポケモンは、その種族の特性に等分する。
// それ以外の型（generic）：上位構築にない型への備え。重みは「それ以外」を1回分として数える（上位構築に n 回出る種族なら 1/(n+1)）。
//   出ない種族は generic だけ。
// generic の中身：Showdown のチャンピオンズの型データ（data/random-battles/champions/sets.json）の役割ごとに、
//   技の候補（movepool）と特性。持ち物・性格・能力ポイントは、上位構築で同じ組み方の型がよく使うものを、出てきた割合で当てる。
//   メガストーンは、上位構築で「メガシンカできる種族がメガストーンを持っていた割合」で当てる。
// ここでの割合はデータからの推定で、仕組みの事実ではない。
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadShowdown, FORMAT, ROOT, showdownCommit } from './showdown/load.ts';

const PS = loadShowdown();
const dex = PS.Dex.forFormat(FORMAT);
const toID = (s: string) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
import { loadSmogon, topKeys, parseSpread, smogonFormatOf } from './season/smogon.ts';
import { LEGACY_FORMAT } from '../src/format.ts';
// 今のシーズン（data/season/current.json）。今のシーズンの構築は重み1、前のシーズンの実際の型（補った型は除く）は重み0.5（利用者の決め事、2026-11-28）
const season = JSON.parse(readFileSync(resolve(ROOT, 'data/season/current.json'), 'utf8'));
/** よく使われる型（Smogon の統計から作る型）の重み。上位構築の型は 1 − これ。 */
const USAGE_WEIGHT = 0.7;
const PREV_WEIGHT = 0.5;
const teams: any[] = [
  ...JSON.parse(readFileSync(resolve(ROOT, season.teams), 'utf8')).map((t: any) => ({ ...t, _w: 1 })),
  ...season.previous.flatMap((f: string) => JSON.parse(readFileSync(resolve(ROOT, f), 'utf8')).map((t: any) => ({ ...t, _w: PREV_WEIGHT, mons: t.mons.filter((m: any) => !m.fill) }))),
];
const smogon = season.smogon ? loadSmogon(resolve(ROOT, season.smogon)) : new Map();
// M-D への対応（2026-12-02）。M-D の統計が出るまでは、SV のバトルスタジアムの統計（season.smogonSV）で次の2つを補う：
//  (a) M-C の統計にも上位構築にもいない種族（M-D で増えたヒードラン等）の「それ以外の型」
//  (b) M-C で禁止で M-D で使える持ち物（こだわりハチマキ・こだわりメガネ・とつげきチョッキ等）の割合
const statsFormat = season.smogon ? smogonFormatOf(resolve(ROOT, season.smogon)) : null;
const sv = season.smogonSV && existsSync(resolve(ROOT, season.smogonSV)) ? loadSmogon(resolve(ROOT, season.smogonSV)) : new Map();
const SV_MIN_RAW = 100;   // SV の統計を種族ごとに使う最低の出現数（統計の Raw count）
const legacyBans = new Set(PS.Dex.formats.get(LEGACY_FORMAT).banlist.map(toID));
// M-C で禁止で、今の形式で使える持ち物（メガストーンは megaOf で扱うので除く）
const NEW_ITEMS = FORMAT === LEGACY_FORMAT ? [] : dex.items.all().filter((it: any) => it.exists && !it.isNonstandard && !it.megaStone && legacyBans.has(it.id)).map((it: any) => it.id as string);
// 今の統計に新しい持ち物が入っていない（統計が前の形式のもの）ときだけ補う
const NEED_NEW_ITEMS = NEW_ITEMS.length > 0 && statsFormat !== FORMAT;
const legalItem = (k: string) => { const it = dex.items.get(k); return it.exists && !it.isNonstandard; };
const ORB_ABILITIES = ['guts', 'poisonheal', 'toxicboost', 'flareboost', 'marvelscale', 'quickfeet'];
const ORBS = ['flameorb', 'toxicorb'];
// SV の統計全体での、新しい持ち物の割合（物理・特殊の別）。種族の統計が少ないときに使う
const isPhys = (moves: Record<string, number>) => {
  let p = 0, s = 0;
  for (const [k, v] of Object.entries(moves)) { const mv = dex.moves.get(k); if (!mv.exists) continue; if (mv.category === 'Physical') p += v; else if (mv.category === 'Special') s += v; }
  return p >= s;
};
const svClass: Record<'phys' | 'spec', { q: number; share: Record<string, number> }> = { phys: { q: 0, share: {} }, spec: { q: 0, share: {} } };
{
  const acc = { phys: { tot: 0, nw: 0, items: {} as Record<string, number> }, spec: { tot: 0, nw: 0, items: {} as Record<string, number> } };
  for (const s of sv.values()) {
    const c = acc[isPhys(s.moves) ? 'phys' : 'spec'];
    for (const [k, v] of Object.entries(s.items as Record<string, number>)) { if (!k || !legalItem(k)) continue; c.tot += v; if (NEW_ITEMS.includes(k)) { c.nw += v; c.items[k] = (c.items[k] ?? 0) + v; } }
  }
  for (const k of ['phys', 'spec'] as const) { const c = acc[k]; svClass[k] = { q: c.tot ? c.nw / c.tot : 0, share: Object.fromEntries(Object.entries(c.items).map(([i, v]) => [i, v / c.nw])) }; }
}
/** 持ち物の候補に、M-D で使えるようになった持ち物を足す。SV の統計全体の、物理・特殊の別の割合 q を、メガストーン以外の持ち物の分に掛ける
 *  （かえんだま・どくどくだまは、根性等の特性を持てる種族だけ）。種族ごとの SV の割合は使わない：SV だけの事情（テラスタル等）で偏る
 *  （例：カイリューのこだわりハチマキが7割になった。2026-12-02） */
function withNewItems(list: { item: string; w: number }[], phys: boolean, abilities: string[]): { item: string; w: number }[] {
  if (!NEED_NEW_ITEMS) return list;
  const c = svClass[phys ? 'phys' : 'spec'];
  const canOrb = abilities.some(a => ORB_ABILITIES.includes(toID(a)));
  const ent = Object.entries(c.share).filter(([i]) => canOrb || !ORBS.includes(i));
  const t = ent.reduce((a, x) => a + x[1], 0);
  const q = c.q * t;
  if (!(q > 0)) return list;
  const isStone = (name: string) => !!dex.items.get(name).megaStone;
  const rest = list.filter(x => !isStone(x.item)).reduce((a, x) => a + x.w, 0);
  const out = list.map(x => isStone(x.item) ? x : { ...x, w: x.w * (1 - q) });
  for (const [i, v] of ent) if (rest * q * v / t >= 0.003) out.push({ item: dex.items.get(i).name, w: rest * q * v / t });
  const tot = out.reduce((a, x) => a + x.w, 0);
  return out.map(x => ({ ...x, w: x.w / tot }));
}
let fromSV = 0, newItemSpecies = 0, fromBattle = 0;
const BD_SPREAD_MAX = Number(process.env.BD_SPREAD_MAX ?? 16);
// ゲーム内の型の割合（Pokémon Champions Battle Data。tools/env/battledata.ts が .cache/env/battledata/<日付>/sets.json に置く。生のデータはリポジトリに入れない）
type BattleSets = { id: string; items: [string, number][]; moves: [string, number][]; abilities: [string, number][]; natures: [string, number][]; spreads: [number[], number][] };
const battleSetsFile = (() => {
  if (process.env.BATTLEDATA_SETS) return process.env.BATTLEDATA_SETS;
  const dir = resolve(ROOT, '.cache/env/battledata');
  if (!existsSync(dir)) return null;
  const days = readdirSync(dir).filter(d => existsSync(resolve(dir, d, 'sets.json'))).sort();
  return days.length ? resolve(dir, days[days.length - 1], 'sets.json') : null;
})();
const battleSets = new Map<string, BattleSets>(battleSetsFile && process.env.NO_BATTLEDATA !== '1'
  ? (JSON.parse(readFileSync(battleSetsFile, 'utf8')) as BattleSets[]).map(s => [s.id, s]) : []);
/** 性格と能力ポイントは別々の割合しかないので、組にする。割合の積に、性格で下がる能力にポイントを振っている組（2より多い）は 0.15 を掛ける。
 *  M-8 の構築記事の型692匹で、記事の性格と能力ポイントの組が上位6つに入った割合：この掛け方 57.5%、掛けない 53.9%、今の Smogon の統計からの型 45.7%（2026-12-15） */
const STAT_KEYS = ['hp', 'atk', 'def', 'spa', 'spd', 'spe'] as const;
function joinSpreads(s: BattleSets, max: number) {
  const out: { nature: string; evs: Record<string, number>; w: number }[] = [];
  for (const [nat, pn] of s.natures) {
    const nature = dex.natures.get(nat); if (!nature.exists) continue;
    for (const [pts, ps] of s.spreads) {
      const evs = Object.fromEntries(STAT_KEYS.map((k, i) => [k, pts[i] ?? 0]));
      const minus = nature.minus as string | undefined;
      const c = minus && evs[minus] > 2 ? 0.15 : 1;
      const w = pn * ps * c;
      if (w > 0) out.push({ nature: nature.name, evs, w });
    }
  }
  return out.sort((a, b) => b.w - a.w).slice(0, max);
}
// 性格と能力ポイントの配分：使われ方の多い順に、合計がこの割合に届くまで取り込む（最大 SPREAD_MAX 通り）
const SPREAD_COVER = Number(process.env.SPREAD_COVER ?? 1), SPREAD_MAX = Number(process.env.SPREAD_MAX ?? 6);
function coverKeys(m: Record<string, number>, cover: number, max: number): string[] {
  const ent = Object.entries(m).filter(([k]) => k).sort((a, b) => b[1] - a[1]);
  const tot = ent.reduce((a, x) => a + x[1], 0); const out: string[] = []; let c = 0;
  for (const [k, v] of ent) { if (out.length >= max || (out.length >= 1 && c >= cover * tot)) break; out.push(k); c += v; }
  return out;
}
const randomSets = JSON.parse(readFileSync(resolve(ROOT, 'vendor/showdown/data/random-battles/champions/sets.json'), 'utf8'));
const gen9Sets = JSON.parse(readFileSync(resolve(ROOT, 'vendor/showdown/data/random-battles/gen9/sets.json'), 'utf8'));
type Stats = Record<'hp' | 'atk' | 'def' | 'spa' | 'spd' | 'spe', number>;

// 組み方の分類（能力ポイントの形）
type Shape = 'fastPhys' | 'fastSpec' | 'bulkyPhys' | 'bulkySpec' | 'physWall' | 'specWall';
function shapeOf(e: Stats): Shape {
  if (e.spe >= 20 && e.atk >= e.spa) return 'fastPhys';
  if (e.spe >= 20) return 'fastSpec';
  if (e.atk >= 20) return 'bulkyPhys';
  if (e.spa >= 20) return 'bulkySpec';
  return e.def >= e.spd ? 'physWall' : 'specWall';
}
const megaOf = (species: any) => dex.items.all().filter((it: any) => it.exists && !it.isNonstandard && it.megaStone && Object.keys(it.megaStone).some(k => toID(k) === species.id || toID(k) === toID(species.baseSpecies)));

// 上位構築から：組み方ごとの持ち物・性格・能力ポイントの出現数、メガストーンを持つ割合
const byShape: Record<string, { items: Map<string, number>; spreads: Map<string, number> }> = {};
let megaCapable = 0, megaHeld = 0;
const seedBySpecies = new Map<string, Map<string, { w: number; set: any }>>();
const seedCount = new Map<string, number>();
for (const t of teams) for (const m of t.mons) {
  const W = t._w;
  const sp = dex.species.get(m.species);
  const item = dex.items.get(m.item);
  const shape = shapeOf(m.evs);
  const bucket = (byShape[shape] ??= { items: new Map(), spreads: new Map() });
  if (!item.megaStone && !item.zMove) bucket.items.set(item.name, (bucket.items.get(item.name) ?? 0) + W);
  const spreadKey = JSON.stringify({ nature: m.nature, evs: m.evs });
  bucket.spreads.set(spreadKey, (bucket.spreads.get(spreadKey) ?? 0) + W);
  if (megaOf(sp).length) { megaCapable += W; if (item.megaStone) megaHeld += W; }
  // seed の型
  const abilities = m.ability ? [dex.abilities.get(m.ability).name] : [...new Set(Object.values(sp.abilities) as string[])];
  const map = seedBySpecies.get(sp.id) ?? new Map();
  for (const ab of abilities) {
    const set = { item: item.name, ability: ab, nature: m.nature, evs: m.evs, moves: m.moves.map((x: string) => dex.moves.get(x).name) };
    const key = JSON.stringify(set);
    const prev = map.get(key);
    map.set(key, { w: (prev?.w ?? 0) + W / abilities.length, set });
  }
  seedBySpecies.set(sp.id, map);
  seedCount.set(sp.id, (seedCount.get(sp.id) ?? 0) + W);
}
const megaRate = megaHeld / megaCapable;

// 役割 → 組み方
function shapesForRole(role: string, phys: boolean): Shape[] {
  switch (role) {
    case 'Fast Attacker': case 'Setup Sweeper': case 'Wallbreaker': case 'Fast Support': return [phys ? 'fastPhys' : 'fastSpec'];
    case 'Bulky Attacker': case 'Bulky Setup': return [phys ? 'bulkyPhys' : 'bulkySpec'];
    case 'Bulky Support': return ['physWall', 'specWall'];
    default: return [phys ? 'fastPhys' : 'fastSpec'];
  }
}
const TOP_ITEMS = 6, TOP_SPREADS = 4;
const top = (m: Map<string, number>, n: number) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);

const out: any = {};
const legalSpecies = dex.species.all().filter((s: any) => s.exists && !s.isNonstandard && !s.battleOnly && !s.isMega && s.tier !== 'Illegal');
let noRandom = 0, fromSmogon = 0;
for (const sp of legalSpecies) {
  const seedMap = seedBySpecies.get(sp.id);
  const n = seedCount.get(sp.id) ?? 0;
  const seed = seedMap ? [...seedMap.values()].map(x => ({ w: x.w, ...x.set })) : [];
  // 技の候補と特性（Showdown の型データ。なければ上位構築に出た技、それもなければ覚える技すべて）
  // チャンピオンズの型データにない種族（M-D で増えた種族）は、第9世代のランダムバトルの型データ（チャンピオンズで覚えられて使える技・特性だけ）を使う（2026-12-02）
  const rsC = randomSets[sp.id] ?? randomSets[toID(sp.baseSpecies)];
  const rs9 = rsC ? null : gen9Sets[sp.id] ?? gen9Sets[toID(sp.baseSpecies)];
  const learn9 = rs9 ? new Set([...dex.species.getMovePool(sp.id)]) : null;
  const rs = rsC ?? (rs9 ? { sets: rs9.sets.map((r: any) => ({ ...r,
    movepool: r.movepool.filter((x: string) => { const mv = dex.moves.get(x); return mv.exists && !mv.isNonstandard && learn9!.has(mv.id); }),
    abilities: r.abilities.filter((a: string) => (Object.values(sp.abilities) as string[]).includes(a)) })).filter((r: any) => r.movepool.length >= 4) } : null);
  let roles: { role: string; pool: string[]; abilities: string[] }[];
  // 特性は、その姿が持てるものだけ（もとの種族の型データを使うとき、姿が持てない特性が入る。例：きずなへんげのゲッコウガにへんげんじざい。2026-12-02）
  const spAbilities = [...new Set(Object.values(sp.abilities) as string[])];
  const ownAb = (abs: string[]) => { const f = abs.filter(a => spAbilities.includes(a)); return f.length ? f : spAbilities; };
  if (rs && rs.sets.length) roles = rs.sets.map((r: any) => ({ role: r.role, pool: r.movepool.map((x: string) => dex.moves.get(x).name), abilities: ownAb(r.abilities) }));
  else {
    noRandom++;
    const pool = seed.length ? [...new Set(seed.flatMap((s: any) => s.moves))] as string[] : [...dex.species.getMovePool(sp.id)].map((id: string) => dex.moves.get(id).name);
    roles = [{ role: 'Unknown', pool, abilities: [...new Set(Object.values(sp.abilities) as string[])] }];
  }
  const megas = megaOf(sp).map((it: any) => it.name);
  // Smogon の統計がある種族は、「それ以外の型」を統計から作る（M-7 の上位構築と比べて、Showdown の型データより現実に近かった。docs/season-import.md）
  //  技の候補：採用率10%以上（多い順に最大10）。持ち物：上位8つ。性格と能力ポイント：使われ方の合計が SPREAD_COVER に届くまで（最大 SPREAD_MAX）。特性：その種族が持てるもの
  //  （既定は上位6つ。2026-12-02 に9割まで（最大40）増やして比べたが、能力の実数のずれが小さくならなかったので6つのまま。docs/search.md）
  // ゲーム内の型の割合（docs/plan.md の EV-7、tools/env/battledata.ts が .cache に置いたもの）がある種族は、「それ以外の型」をそれから作る。
  // 今のシーズンのランクバトルの数字なので、Smogon の統計より優先する。重みは Smogon のときと同じ 70%（上位構築の型 30%）
  const bd = battleSets.get(sp.id);
  if (bd) {
    const legalAb = (Object.values(sp.abilities) as string[]);
    const abW = bd.abilities.filter(([k]) => legalAb.some(a => toID(a) === toID(k)));
    const abilities = abW.length ? abW.filter(([, v]) => v >= 0.1 * abW[0][1]).map(([k]) => dex.abilities.get(k).name) : [...new Set(legalAb)];
    const learn = new Set([...dex.species.getMovePool(sp.id)].concat([...dex.species.getMovePool(toID(sp.baseSpecies))]));
    const moves = bd.moves.filter(([k, v]) => v >= 0.1 && learn.has(toID(k)) && !dex.moves.get(k).isNonstandard).slice(0, 10);
    const items = bd.items.filter(([k, v]) => v > 0 && legalItem(k));
    const itemTotal = items.reduce((a, x) => a + x[1], 0);
    const spreads = joinSpreads(bd, BD_SPREAD_MAX);
    if (moves.length >= 4 && items.length && spreads.length) {
      const spTotal = spreads.reduce((a, x) => a + x.w, 0);
      out[sp.id] = { name: sp.name, seedCount: n, otherWeight: n ? USAGE_WEIGHT : 1, seed, generic: [{
        role: 'BattleData', pool: moves.map(([k]) => dex.moves.get(k).name), poolW: moves.map(([, v]) => +v.toFixed(4)), abilities,
        items: items.map(([k, v]) => ({ item: dex.items.get(k).name, w: v / itemTotal })),
        spreads: spreads.map(x => ({ nature: x.nature, evs: x.evs, w: x.w / spTotal })),
      }] };
      fromBattle++;
      continue;
    }
  }
  const sm = smogon.get(sp.id);
  if (sm && sm.count > 0) {
    const legalAb = (Object.values(sp.abilities) as string[]);
    const abW = Object.entries(sm.abilities as Record<string, number>).filter(([k]) => legalAb.some(a => toID(a) === k));
    const abilities = abW.length ? abW.sort((a, b) => b[1] - a[1]).filter(([, v]) => v >= 0.1 * abW[0][1]).map(([k]) => dex.abilities.get(k).name) : [...new Set(legalAb)];
    const pool = Object.entries(sm.moves as Record<string, number>).filter(([k, v]) => k && v / sm.count >= 0.1).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([k]) => dex.moves.get(k).name);
    const items = topKeys(sm.items, 8).filter(k => dex.items.get(k).exists);
    const itemTotal = items.reduce((a, k) => a + sm.items[k], 0);
    const spreads = SPREAD_COVER >= 1 ? topKeys(sm.spreads, SPREAD_MAX) : coverKeys(sm.spreads, SPREAD_COVER, SPREAD_MAX);
    const spTotal = spreads.reduce((a, k) => a + sm.spreads[k], 0);
    if (pool.length >= 4 && items.length && spreads.length) {
      // 技ごとの採用率（Smogon の統計。技の選ばれやすさに使う）
      const poolW = pool.map(name => +((sm.moves as Record<string, number>)[toID(name)] / sm.count).toFixed(4));
      // 重み：よく使われる型（Smogon の毎月の使用率から作る型）70%、上位構築の型30%（利用者の決め事、2026-12-01。
      // 上位構築を信じすぎると、今の環境で増えた型（わるだくみゲンガー等）を見込めないため）。上位構築にない種族はよく使われる型だけ
      out[sp.id] = { name: sp.name, seedCount: n, otherWeight: n ? USAGE_WEIGHT : 1, seed, generic: [{
        role: 'Smogon', pool, poolW, abilities,
        items: withNewItems(items.map(k => ({ item: dex.items.get(k).name, w: sm.items[k] / itemTotal })), isPhys(sm.moves), abilities),
        spreads: spreads.map(k => { const p = parseSpread(k); return { nature: dex.natures.get(p.nature).name, evs: p.evs, w: sm.spreads[k] / spTotal }; }),
      }] };
      fromSmogon++; if (NEED_NEW_ITEMS) newItemSpecies++;
      continue;
    }
  }
  // 今の統計にも上位構築にもいない種族（M-D で増えた種族）：SV のバトルスタジアムの統計から作る（技・特性・持ち物はチャンピオンズで使えるものだけ。
  // 能力ポイントは努力値から直したもの。メガストーンを持てる種族は、上位構築のメガストーンを持つ割合 megaRate で足す）
  // （チャンピオンズの型データがある種族は M-C から使える種族なので、SV の統計は使わない）
  const svs = sv.get(sp.id) ?? sv.get(toID(sp.baseSpecies));
  if (!seed.length && !(randomSets[sp.id] ?? randomSets[toID(sp.baseSpecies)]) && svs && svs.raw >= SV_MIN_RAW) {
    const learn = new Set([...dex.species.getMovePool(sp.id)]);
    const legalAb = (Object.values(sp.abilities) as string[]);
    const abW = Object.entries(svs.abilities as Record<string, number>).filter(([k]) => legalAb.some(a => toID(a) === k));
    const abilities = abW.length ? abW.sort((a, b) => b[1] - a[1]).filter(([, v]) => v >= 0.1 * abW[0][1]).map(([k]) => dex.abilities.get(k).name) : [...new Set(legalAb)];
    const pool = Object.entries(svs.moves as Record<string, number>).filter(([k, v]) => k && learn.has(k) && !dex.moves.get(k).isNonstandard && v / svs.count >= 0.1).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([k]) => dex.moves.get(k).name);
    // 重み（レートの重みつきの数）が全体の1%に満たない持ち物・配分は入れない（重み0の持ち物が候補に入り、その型の確率が0になった。2026-12-02）
    const sumOf = (o: Record<string, number>) => Object.values(o).reduce((a, b) => a + b, 0);
    const items = topKeys(svs.items, 8).filter(k => legalItem(k) && svs.items[k] >= 0.01 * sumOf(svs.items));
    const itemTotal = items.reduce((a, k) => a + svs.items[k], 0);
    const spreads = topKeys(svs.spreads, SPREAD_MAX).filter(k => svs.spreads[k] >= 0.01 * sumOf(svs.spreads));
    const spTotal = spreads.reduce((a, k) => a + svs.spreads[k], 0);
    if (pool.length >= 4 && items.length && spreads.length) {
      const poolW = pool.map(name => +((svs.moves as Record<string, number>)[toID(name)] / svs.count).toFixed(4));
      const itemList = items.map(k => ({ item: dex.items.get(k).name, w: (megas.length ? 1 - megaRate : 1) * svs.items[k] / itemTotal }));
      for (const ms of megas) itemList.push({ item: ms, w: megaRate / megas.length });
      out[sp.id] = { name: sp.name, seedCount: 0, otherWeight: 1, seed, generic: [{
        role: 'SV', pool, poolW, abilities, items: itemList,
        spreads: spreads.map(k => { const p = parseSpread(k); return { nature: dex.natures.get(p.nature).name, evs: p.evs, w: svs.spreads[k] / spTotal }; }),
      }] };
      fromSV++;
      continue;
    }
  }
  const generic = roles.map(r => {
    const dmg = r.pool.map(x => dex.moves.get(x)).filter((mv: any) => mv.category !== 'Status');
    const phys = dmg.filter((mv: any) => mv.category === 'Physical').length >= dmg.filter((mv: any) => mv.category === 'Special').length;
    const shapes = shapesForRole(r.role, phys);
    const items = new Map<string, number>(), spreads = new Map<string, number>();
    for (const sh of shapes) {
      const b = byShape[sh]; if (!b) continue;
      for (const [k, v] of top(b.items, TOP_ITEMS)) items.set(k, (items.get(k) ?? 0) + v);
      for (const [k, v] of top(b.spreads, TOP_SPREADS)) spreads.set(k, (spreads.get(k) ?? 0) + v);
    }
    // 割合にそろえる。メガストーンは別枠で megaRate
    const itemTotal = [...items.values()].reduce((a, b) => a + b, 0);
    let itemList = [...items.entries()].map(([item, v]) => ({ item, w: (megas.length ? 1 - megaRate : 1) * v / itemTotal }));
    for (const ms of megas) itemList.push({ item: ms, w: megaRate / megas.length });
    itemList = withNewItems(itemList, phys, r.abilities);
    const spreadTotal = [...spreads.values()].reduce((a, b) => a + b, 0);
    return {
      role: r.role, pool: r.pool, abilities: r.abilities,
      items: itemList,
      spreads: [...spreads.entries()].map(([k, v]) => ({ ...JSON.parse(k), w: v / spreadTotal })),
    };
  });
  out[sp.id] = { name: sp.name, seedCount: n, otherWeight: 1 / (n + 1), seed, generic };
  if (NEED_NEW_ITEMS) newItemSpecies++;
}
mkdirSync(resolve(ROOT, 'data/priors'), { recursive: true });
writeFileSync(resolve(ROOT, process.env.PRIORS_OUT ?? 'data/priors/sets.json'), JSON.stringify({
  source: `${season.teams}（重み1）${season.previous.length ? `、${season.previous.join('、')}（実際の型、重み${PREV_WEIGHT}）` : ''}、${battleSets.size ? `ゲーム内の型の割合 ${battleSetsFile!.split('/').slice(-2, -1)[0]}（Pokémon Champions Battle Data、${battleSets.size}種族）、` : ''}Smogon の統計 ${season.smogon ?? 'なし'}${sv.size ? `、SV の統計 ${season.smogonSV}（M-D で増えた種族と、M-D で使えるようになった持ち物の割合${NEED_NEW_ITEMS ? '' : '。今は使っていない'}）` : ''}、形式 ${FORMAT}、Showdown ${showdownCommit()} の data/random-battles/champions/sets.json から tools/gen-priors.ts で作成`,
  megaRate, species: out,
}));
console.log(`種族 ${legalSpecies.length}（上位構築に出る ${seedBySpecies.size}、それ以外の型をゲーム内の型の割合から作った ${fromBattle}、Smogon の統計から作った ${fromSmogon}、SV の統計から作った ${fromSV}、Showdown の型データがない ${noRandom}）、メガストーンを持つ割合 ${megaRate.toFixed(3)}`);
if (NEED_NEW_ITEMS) console.log(`M-D で使えるようになった持ち物 ${NEW_ITEMS.join('、')} を足した種族 ${newItemSpecies}。全体の割合：物理 ${svClass.phys.q.toFixed(3)}、特殊 ${svClass.spec.q.toFixed(3)}`);
