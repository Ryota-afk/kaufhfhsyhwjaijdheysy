// 構築の集まりを作る（docs/plan.md EV-2）。data/env/teams.json に書く。
// 集めるもの：
//   db：バトルデータベースの上位構築 M-1〜（data/season/raw/pokedb_s{n}_single.json）。今の形式で使えない種族がいる構築は外す
//   meta：裏の計算で見つけた構築（data/meta/search/state.json）
//   log：対戦記録の相手の6匹（data/logs/、持ち物は分からないので、ゲーム内データの持ち物の割合で当てはめる）
//   mates：ゲーム内データの「一緒に使われる」から作った構築（.cache/env/battledata/<日付>/sets.json があるときだけ）
//   br：環境を回す仕組みが、7日後の予想に勝つ構築として足したもの（data/env/extra.json、tools/env/evolve.ts）
//   seen：サイトで手で入れた構築・流行っているポケモン（data/env/sightings/、src/env/sightings.ts。EV-10）
//   sns：Bluesky の投稿の文字に書かれた6匹（data/env/sns.json、tools/env/bluesky.ts。EV-8）
// 使い方：npx tsx tools/env/teams.ts [--mates 400]
import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync } from 'node:fs';
import { convertSeason } from '../season/pokedb.ts';
import { indexPool, assemble, teamFromTeammates, teamKey } from '../../src/env/teams.ts';
import type { PoolSet } from '../../src/meta/team.ts';
import { checkSighting, MON_TEAMS, type Sighting } from '../../src/env/sightings.ts';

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
  return (JSON.parse(readFileSync('data/env/sns.json', 'utf8')).teams as { url: string; date: string; species: string[]; mons?: { species: string; item?: string; moves?: string[] }[] }[])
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

  const teams: { src: string; ref: string; ids: number[] }[] = [];
  const seen = new Set<string>();
  const counts: Record<string, { read: number; kept: number; dup: number; dropped: number }> = {};
  const add = (src: string, ref: string, ids: number[] | null) => {
    const c = counts[src] ??= { read: 0, kept: 0, dup: 0, dropped: 0 };
    c.read++;
    if (!ids) { c.dropped++; return; }
    const k = teamKey(ids);
    if (seen.has(k)) { c.dup++; return; }
    seen.add(k); c.kept++;
    teams.push({ src, ref, ids });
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
      if (sg.kind === 'team') { add('seen', `${sg.date} 構築`, assemble(ix, sg.mons, itemShareOf)); continue; }
      // ポケモン1匹：そのポケモンから始めて、一緒に使われるポケモンで6匹にした構築を MON_TEAMS 個（入れたものごとに同じ乱数で作る）
      let st = (parseInt(sg.id.replace(/\D/g, '').slice(-9) || '1', 10) % 2147483646) + 1;
      const rand = () => { st = (st * 16807) % 2147483647; return st / 2147483647; };
      for (let i = 0; i < MON_TEAMS; i++) add('seen', `${sg.date} ${sg.mons[0].species} ${i + 1}`, teamFromTeammates(ix, share, mates, rand, itemShareOf, sg.mons[0]));
    }
  }

  // sns：Bluesky の投稿の文字に書かれた6匹
  for (const t of loadSns()) add('sns', t.id, assemble(ix, t.mons, itemShareOf));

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
