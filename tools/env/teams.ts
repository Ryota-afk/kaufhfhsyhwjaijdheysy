// 構築の集まりを作る（docs/plan.md EV-2）。data/env/teams.json に書く。
// 集めるもの：
//   db：バトルデータベースの上位構築 M-1〜（data/season/raw/pokedb_s{n}_single.json）。今の形式で使えない種族がいる構築は外す
//   meta：裏の計算で見つけた構築（data/meta/search/state.json）
//   log：対戦記録の相手の6匹（data/logs/、持ち物は分からないので、ゲーム内データの持ち物の割合で当てはめる）
//   mates：ゲーム内データの「一緒に使われる」から作った構築（.cache/env/battledata/<日付>/sets.json があるときだけ）
//   br：環境を回す仕組みが、7日後の予想に勝つ構築として足したもの（data/env/extra.json、tools/env/evolve.ts）
//   seen：サイトで手で入れた構築・流行っているポケモン（data/env/sightings/、src/env/sightings.ts。EV-10）
//   sns：Bluesky の投稿の文字に書かれた6匹と、画像から読んだ構築（data/env/sns.json、tools/env/bluesky.ts・ocr_team.py。EV-8・EV-9b）
// seen と sns のうち、型まで読めた構築は、読んだ型をそのまま mons に持つ（近い型に置きかえない。EV-9b）。ids は相性の式で見積もるための近い型の番号。
// 使い方：npx tsx tools/env/teams.ts [--mates 400]
import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync } from 'node:fs';
import { loadShowdown, FORMAT } from '../showdown/load.ts';
import { convertSeason } from '../season/pokedb.ts';
import { indexPool, assemble, candidates, teamFromTeammates, teamKey } from '../../src/env/teams.ts';
import type { PoolSet } from '../../src/meta/team.ts';
import { completeSet, readEnough, type ExactSet } from '../../src/env/exact.ts';
import { looksDoubles } from '../../src/env/sns.ts';
import { monKeys } from '../../src/select/remap.ts';
import { checkSighting, MON_TEAMS, type Sighting, type SightingMon } from '../../src/env/sightings.ts';

const toID = (s: string) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

/** 手で入れた構築・ポケモン（data/env/sightings/*.json）。形の違うものは理由を出して飛ばす */
export function loadSightings(): Sighting[] {
  const dir = 'data/env/sightings';
  if (!existsSync(dir)) return [];
  const out: Sighting[] = [];
  for (const f of readdirSync(dir).filter(f => f.endsWith('.json')).sort()) {
    try {
      const x = JSON.parse(readFileSync(`${dir}/${f}`, 'utf8'));
      const why = checkSighting(x);
      if (why) { console.log(`手で入れたもの ${f} を飛ばす：${why}`); continue; }
      out.push(x);
    } catch (e: any) { console.log(`手で入れたもの ${f} を読めない：${e?.message ?? e}`); }
  }
  return out;
}

/** Bluesky から読んだ構築を、手で入れた構築と同じ形にする（使われ方を上げるのにも使う） */
export function loadSns(): Sighting[] {
  if (!existsSync('data/env/sns.json')) return [];
  // mons（画像の文字から読んだ構築：持ち物・技つき。tools/env/ocr_team.py）があれば、それを使う
  return (JSON.parse(readFileSync('data/env/sns.json', 'utf8')).teams as { url: string; date: string; species: string[]; mons?: SightingMon[]; doubles?: boolean }[])
    // ダブルの構築は使わない
    .filter(t => !t.doubles && !looksDoubles(t.mons ?? []))
    .map(t => ({ id: t.url, date: t.date, kind: 'team' as const, mons: t.mons ?? t.species.map(species => ({ species })), url: t.url }));
}

/** いちばん新しい日付の、ゲーム内データの型の割合（作業用の置き場）。なければ null */
export function latestSets(): { date: string; sets: any[] } | null {
  const dir = '.cache/env/battledata';
  if (!existsSync(dir)) return null;
  const dates = readdirSync(dir).filter(d => existsSync(`${dir}/${d}/sets.json`)).sort();
  if (!dates.length) return null;
  const date = dates[dates.length - 1];
  return { date, sets: JSON.parse(readFileSync(`${dir}/${date}/sets.json`, 'utf8')) };
}

// 名前を Showdown の書き方（英語名）にそろえ、構築全体を検査する
let PS: any = null;
const showdown = () => PS ??= loadShowdown();
function normal(m: { species: string; item: string; ability: string; nature: string; evs: any; moves: string[] }): ExactSet {
  const dex = showdown().Dex.forFormat(FORMAT), n = (k: string, x: string) => dex[k].get(x).name as string;
  return { species: n('species', m.species), item: n('items', m.item), ability: n('abilities', m.ability), nature: n('natures', m.nature), evs: { ...m.evs }, moves: m.moves.map(x => n('moves', x)) };
}
function teamCheck() {
  const v = showdown().TeamValidator.get(FORMAT), ivs = { hp: 31, atk: 31, def: 31, spa: 31, spd: 31, spe: 31 };
  return (mons: ExactSet[]) => v.validateTeam(mons.map(m => ({ name: '', ...m, evs: { ...m.evs }, ivs, level: 50 }))) as string[] | null;
}

function main() {
  const args = process.argv.slice(2);
  const nMates = Number(args[args.indexOf('--mates') + 1]) || 400;
  const pool: PoolSet[] = JSON.parse(readFileSync('data/meta/pool.json', 'utf8')).sets;
  const ix = indexPool(pool);
  const ja = JSON.parse(readFileSync('data/names/ja.json', 'utf8'));
  const bd = latestSets();
  // 持ち物の割合（ゲーム内データ）：種族 id → 持ち物 id → 割合
  const itemShare = new Map<string, Map<string, number>>();
  for (const s of bd?.sets ?? []) itemShare.set(toID(s.id), new Map(s.items.map(([n, p]: [string, number]) => [toID(n), p])));
  const itemShareOf = (sp: string) => itemShare.get(sp);

  const teams: { src: string; ref: string; ids: number[]; mons?: ExactSet[]; date?: string }[] = [];
  const seen = new Set<string>();
  const counts: Record<string, { read: number; kept: number; dup: number; dropped: number }> = {};
  const add = (src: string, ref: string, ids: number[] | null, exact?: { mons: ExactSet[]; date: string } | null) => {
    const c = counts[src] ??= { read: 0, kept: 0, dup: 0, dropped: 0 };
    c.read++;
    if (!ids) { c.dropped++; return; }
    const k = exact ? monKeys(exact.mons).sort().join() : teamKey(ids);
    if (seen.has(k)) { c.dup++; return; }
    seen.add(k); c.kept++;
    teams.push({ src, ref, ids, ...(exact ?? {}) });
  };

  // 読んだ型をそのまま使う形にする。足りないところは近い型で補い、今の形式の検査（構築全体）を通ったものだけ。6匹のうち4匹以上がそのまま使えるとき
  const priors = JSON.parse(readFileSync('data/priors/sets.json', 'utf8')).species, exactLog = { few: 0, bad: 0 };
  let check: ((mons: ExactSet[]) => string[] | null) | null = null;
  const exactOf = (sg: Sighting, ids: number[]): { mons: ExactSet[]; date: string } | null => {
    if (sg.mons.every(m => !readEnough(m))) return null;
    const own = sg.mons.map(m => completeSet(m, priors[toID(m.species)]));
    if (own.filter(Boolean).length < 4) { exactLog.few++; return null; }
    const mons = own.map((s, i) => normal(s ?? pool[ids[i]]));
    check ??= teamCheck();
    const err = check(mons);
    if (err) { exactLog.bad++; console.log(`検査を通らない（${sg.id}）：${err.slice(0, 3).join(' / ')}`); return null; }
    return { mons, date: sg.date };
  };

  // 近い型だけでは決まり（持ち物の重なり、メガストーン2つまで）を満たす組が作れないときも、読んだ型そのものが検査を通れば使う。
  // そのときの ids は、1匹ずつのいちばん近い型（相性の式で見積もるためだけに使う）
  const addRead = (src: string, ref: string, sg: Sighting) => {
    const ids = assemble(ix, sg.mons, itemShareOf);
    if (ids) return add(src, ref, ids, exactOf(sg, ids));
    const near = sg.mons.map(m => candidates(ix, m.species, m.item ?? '', itemShareOf(toID(m.species)), m.moves ?? [])[0]?.id);
    const exact = near.every(x => x !== undefined) ? exactOf(sg, near) : null;
    add(src, ref, exact ? near : null, exact);
  };

  // db：上位構築（新しいシーズンから）
  const files = readdirSync('data/season/raw').map(f => /^pokedb_s(\d+)_single\.json$/.exec(f)).filter(Boolean).map(m => Number(m![1])).sort((a, b) => b - a);
  for (const n of files) {
    const conv = convertSeason(JSON.parse(readFileSync(`data/season/raw/pokedb_s${n}_single.json`, 'utf8')), ja);
    for (const t of conv.teams) {
      if (t.mons.some(m => !m.species)) { add('db', `M-${n} ${t.rank}位`, null); continue; }
      add('db', `M-${n} ${t.rank}位`, assemble(ix, t.mons.map(m => ({ species: m.species!, item: m.item })), itemShareOf));
    }
  }
  // meta：裏の計算で見つけた構築
  if (existsSync('data/meta/search/state.json')) {
    const st = JSON.parse(readFileSync('data/meta/search/state.json', 'utf8'));
    st.population.forEach((p: any, i: number) => add('meta', `見つけた構築 ${i + 1}番`, p.team.every((id: number) => pool[id]) ? p.team : null));
  }
  // log：対戦記録の相手
  for (const f of readdirSync('data/logs').filter(f => f.endsWith('.json')).sort()) {
    const d = JSON.parse(readFileSync(`data/logs/${f}`, 'utf8'));
    const sp: string[] = d.setup?.oppSpecies ?? [];
    add('log', f.replace(/\.json$/, ''), sp.length === 6 ? assemble(ix, sp.map(species => ({ species })), itemShareOf) : null);
  }
  // br：環境を回す仕組みが足した構築
  if (existsSync('data/env/extra.json')) {
    for (const t of JSON.parse(readFileSync('data/env/extra.json', 'utf8')).teams) add('br', `${t.date} ${t.from}`, t.ids.every((id: number) => pool[id]) ? t.ids : null);
  }
  // mates：ゲーム内データの「一緒に使われる」から
  if (bd) {
    const usage = JSON.parse(readFileSync('data/env/usage.json', 'utf8'));
    const share = new Map<string, number>(usage.usage.map((u: any) => [u.id, u.share]));
    const mates = new Map<string, string[]>(bd.sets.map((s: any) => [toID(s.id), s.teammates]));
    let st = 12345; const rand = () => { st = (st * 16807) % 2147483647; return st / 2147483647; };
    for (let i = 0; i < nMates; i++) add('mates', `${bd.date} ${i + 1}`, teamFromTeammates(ix, share, mates, rand, itemShareOf));
  } else console.log('ゲーム内データの型の割合が作業用の置き場にないので、mates は作らない');

  // seen：手で入れた構築・流行っているポケモン
  {
    const usage = existsSync('data/env/usage.json') ? JSON.parse(readFileSync('data/env/usage.json', 'utf8')) : { usage: [] };
    const share = new Map<string, number>(usage.usage.map((u: any) => [u.id, u.share]));
    const mates = new Map<string, string[]>((bd?.sets ?? []).map((s: any) => [toID(s.id), s.teammates]));
    for (const sg of loadSightings()) {
      if (sg.kind === 'team') { addRead('seen', `${sg.date} 構築`, sg); continue; }
      // ポケモン1匹：そのポケモンから始めて、一緒に使われるポケモンで6匹にした構築を MON_TEAMS 個（入れたものごとに同じ乱数で作る）
      let st = (parseInt(sg.id.replace(/\D/g, '').slice(-9) || '1', 10) % 2147483646) + 1;
      const rand = () => { st = (st * 16807) % 2147483647; return st / 2147483647; };
      for (let i = 0; i < MON_TEAMS; i++) add('seen', `${sg.date} ${sg.mons[0].species} ${i + 1}`, teamFromTeammates(ix, share, mates, rand, itemShareOf, sg.mons[0]));
    }
  }

  // sns：Bluesky の投稿の文字に書かれた6匹
  for (const t of loadSns()) addRead('sns', t.id, t);
  const ex = teams.filter(t => t.mons);
  console.log(`型をそのまま使う構築 ${ex.length}（一覧の近い型のままにした構築：型が足りない ${exactLog.few}、検査を通らない ${exactLog.bad}）`);

  const out = {
    note: '構築の集まり（docs/plan.md EV-2）。ids は data/meta/pool.json の型の番号。src：db＝バトルデータベースの上位構築、meta＝裏の計算で見つけた構築、log＝対戦記録の相手、mates＝ゲーム内データの「一緒に使われる」から作った構築、br＝環境を回す仕組みが足した構築、seen＝サイトで手で入れた構築・流行っているポケモンから作った構築、sns＝Bluesky の投稿の文字に書かれた構築',
    madeAt: new Date().toISOString(), poolSets: pool.length, battledataDate: bd?.date ?? null, counts,
    teams,
  };
  mkdirSync('data/env', { recursive: true });
  writeFileSync('data/env/teams.json', JSON.stringify(out) + '\n');
  console.log(JSON.stringify(counts), `合計 ${teams.length}`);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
