// 先回りの計算：「よく使う」の印をつけたパーティ × 上位構築ごとに、選出の表（60×60）を AIどうしの対戦で埋め、
// data/precomputed/<パーティの番号>/<構築の順位>.json に保存する。時間で区切り、次の回は保存した数から続ける。
// 使い方：npx tsx tools/select/precompute.ts [--minutes 分] [--shard 番号 --shards 数] [--threads 数] [--party ファイル] [--ranks 1,3,4] [--source season|meta]
//   --source meta：相手の構築を、裏の計算で見つけた構築（data/meta/search/state.json、docs/plan.md の MT-3）のうち使われ方が2%以上のものにする。
//     使われ方の多い順に作る。表は <パーティ>/meta-<集まりの番号+1>.json（番号は集まりに足した順で、変わらない）。
//   --source env：相手の構築を、環境を回す仕組み（data/env/state.json、docs/plan.md の EV-6）の今の環境と7日後の予想で多い構築の上位 --env-top（既定200）にする。
//     1構築あたり、こちらの選べる行×相手の60列の全部のマスを1試合ずつ（n0＝1、段階なし。約2千試合）。表は <パーティ>/env-<番号>.json（番号は構築の型の番号から作る）。
//     狙いは1つの表の精度ではなく、多くの構築で「種族どうしの相性」の材料を集めること（選出の画面の近い構築からの見積もり、tools/select/finish.ts）。
//   --status：作るべき表が全部できたかを data/meta/tables.json（--source env は data/env/tables.json）に書くだけ（試合は打たない）
//   --play perfect|hidden：表の試合の打ち方（既定は --source meta なら hidden、ほかは perfect）。
//     perfect：両者が相手の型を全部知っている試合。hidden：相手の型が見えない前提の試合（OS-4b の実験で採用、docs/plan.md。1試合が約3.2倍重い）
//   確かめ用：[--out 保存先] [--iters 探索の回数 --n0 最初の試合数 --levels 16,32,64]
import { envTableNo } from '../../src/env/targets.ts';
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { partyKey as keyOf, plainSet } from '../../src/select/key.ts';
import { Worker } from 'node:worker_threads';
import { loadShowdown, showdownCommit, FORMAT } from '../showdown/load.ts';
import { emptyStats, nextWork, solveTable, allowedRows, SIZE, type TableStats } from '../../src/select/table.ts';
import { TABLE_FAINT } from '../../src/select/cell.ts';
import { monKeys, alignOrder } from '../../src/select/remap.ts';
import { loadCarry, usableStats } from './carry-lib.ts';

const arg = (name: string, d: string) => { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : d; };
const MINUTES = Number(arg('minutes', '10')), SHARD = Number(arg('shard', '0')), SHARDS = Number(arg('shards', '1'));
const THREADS = Number(arg('threads', String(availableParallelism())));
const SAVE_EVERY_MS = 3 * 60 * 1000;
// AI と試合数の設定（docs/select.md の測定で決めた値）。AI の探索の回数か最初の試合数を変えたら、保存済みの表は作り直しになる。
// 試合を足す段階（levels）は、増やしても前の試合をそのまま使い、続きから足す（2026-11-28、利用者の承認で 16,32 → 16,32,64,128）
// faint：死に出しの選び方（src/select/cell.ts の TABLE_FAINT）。変えたら作り直し
// play：表の試合の打ち方（上の --play）。変えたら作り直し。印のない古い表は perfect
const SOURCE = arg('source', 'season');
const PLAY = arg('play', SOURCE === 'meta' || SOURCE === 'env' ? 'hidden' : 'perfect');
if (PLAY !== 'perfect' && PLAY !== 'hidden') throw new Error(`--play は perfect か hidden：${PLAY}`);
const AI = { iters: Number(arg('iters', '100')), n0: Number(arg('n0', SOURCE === 'env' ? '1' : '4')), levels: arg('levels', SOURCE === 'env' ? '' : '16,32,64,128').split(',').filter(Boolean).map(Number), faint: TABLE_FAINT, play: PLAY };
// 保存先（確かめ用に別の場所へ書ける）
const OUT = arg('out', 'data/precomputed');
const deadline = Date.now() + MINUTES * 60 * 1000;
// 表を作った Showdown の版。表に残す（2026-12-03 から。それより前の表にはない）
const SHOWDOWN = showdownCommit();
// 作り直す表の一覧（<保存先>/rebuild.json）。Showdown を上げて対戦の処理が変わった表を、新しい版で作り直す。
// 一覧にある表は、今の版で作ったという印（showdown）がなければ、古い表を「<順位>.showdown-<古い版>.json」に写して残し、空から作り直す。
// 写しはまとめ（finish.ts）とサイトには読まれない。古い表を直接動かさないのは、動いている裏の計算が古い表を書き戻しても、次の回で作り直せるようにするため
const rebuild: { file: string; before: string; reason: string }[] = existsSync(`${OUT}/rebuild.json`) ? JSON.parse(readFileSync(`${OUT}/rebuild.json`, 'utf8')).tables : [];

const PS = loadShowdown();
const validator = PS.TeamValidator.get(FORMAT);
const toID = (s: string) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const plain = plainSet;

// 対象のパーティ：--party で1つ、なければ data/parties/ のうち precompute が true のもの
const partyFiles = arg('party', '') ? [arg('party', '')] : (existsSync('data/parties') ? readdirSync('data/parties').filter(f => f.endsWith('.json')).map(f => `data/parties/${f}`) : []);
const parties = partyFiles.map(f => JSON.parse(readFileSync(f, 'utf8'))).filter((p: any) => arg('party', '') || p.precompute);
const valid = (mons: any[]) => !validator.validateTeam(mons.map((m: any) => ({ ...m, name: '', level: 50, ivs: { hp: 31, atk: 31, def: 31, spa: 31, spd: 31, spe: 31 } })));
const rankFilter = arg('ranks', '') ? new Set(arg('ranks', '').split(',').map(Number)) : null;
// 今のシーズンの上位構築（data/season/current.json）、または裏の計算で見つけた構築（--source meta）
const seasonCfg = JSON.parse(readFileSync('data/season/current.json', 'utf8'));
export const META_MIN_WEIGHT = 0.02;
function metaTeams(): any[] {
  const f = 'data/meta/search/state.json';
  if (!existsSync(f)) return [];
  const st = JSON.parse(readFileSync(f, 'utf8'));
  const pool = JSON.parse(readFileSync('data/meta/pool.json', 'utf8')).sets;
  const w: number[] = st.weights ?? [];
  return st.population.map((m: any, i: number) => ({ rank: i + 1, season: 'meta', weight: w[i] ?? 0, mons: m.team.map((id: number) => plainSet(pool[id])) }))
    .filter((t: any) => t.weight >= META_MIN_WEIGHT)
    .sort((a: any, b: any) => b.weight - a.weight);
}
// 環境を回す仕組みの構築：今の環境（now）と7日後の予想（future）の大きいほうで並べた上位。番号は型の番号の並びから作る（日をまたいでも同じ構築は同じ番号）
export const ENV_TOP = Number(arg('env-top', '200'));
// 表を作る相手は data/env/table-targets.json（tools/env/evolve.ts が、前の回の表が全部終わったときだけ作り直す）に決めておく。
// 毎日の環境の見積もりで上位の構築が入れ替わっても、作りかけの表を捨てないため。ファイルがなければ state.json の上位から選ぶ
export const ENV_ROUND = existsSync('data/env/table-targets.json') ? JSON.parse(readFileSync('data/env/table-targets.json', 'utf8')).round ?? null : null;
function envTeams(): any[] {
  const tf = 'data/env/table-targets.json', f = 'data/env/state.json';
  const src = existsSync(tf) ? JSON.parse(readFileSync(tf, 'utf8')).teams : existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')).teams : null;
  if (!src) return [];
  const pool = JSON.parse(readFileSync('data/meta/pool.json', 'utf8')).sets;
  return src.map((t: any) => ({ rank: envTableNo(t.ids, t.mons && monKeys(t.mons)), season: 'env', weight: Math.max(t.now, t.future), ids: t.ids, exact: !!t.mons, mons: (t.mons ?? t.ids.map((id: number) => pool[id])).map(plainSet) }))
    .sort((a: any, b: any) => b.weight - a.weight).slice(0, ENV_TOP);
}
const teams = (SOURCE === 'meta' ? metaTeams() : SOURCE === 'env' ? envTeams() : JSON.parse(readFileSync(seasonCfg.teams, 'utf8')).sort((a: any, b: any) => a.rank - b.rank))
  .filter((t: any) => (!rankFilter || rankFilter.has(t.rank)) && valid(t.mons));
// 仕事の並び：順位の高い構築から、パーティを順に。分担は番号の余りで分ける
const items: { party: any; team: any }[] = [];
for (const team of teams) for (const party of parties) items.push({ party, team });
const mine = items.filter((_, i) => i % SHARDS === SHARD);
console.log(`対象：パーティ ${parties.length}、構築 ${teams.length}、試合の打ち方 ${PLAY === 'hidden' ? '相手の型が見えない前提' : '両者が型を知っている'}、この分担の仕事 ${mine.length}、手伝い ${THREADS}、${MINUTES}分で区切る`);

interface Saved { party: string; partyKey: string; mons?: string[]; carried?: string[]; showdown?: string; team: { rank: number; season: string; species: string[]; ids?: number[]; keys?: string[] }; ai: typeof AI; n: number[]; w: number[]; level: number; done: boolean; games: number; seconds: number; solution?: any; updatedAt: string }
// パーティの中身（6匹の型）が同じかどうかの目印。名前や印を変えただけでは作り直さない
const partyKey = (party: any) => keyOf(party.mons);
// 表のファイル：M-7 は <順位>.json（最初に作った形のまま）、ほかのシーズンは m<番号>-<順位>.json。前のシーズンの表は残す
const fileOf = (party: any, team: any) => `${OUT}/${party.id}/${team.season === 'M-7' ? '' : `${String(team.season).toLowerCase().replace('-', '')}-`}${team.rank}.json`;
function load(party: any, team: any): Saved {
  const f = fileOf(party, team);
  // 保存した表がある相手は、表に書いてある並びにそろえる（同じ6匹で並びだけ違う構築が、同じ番号になるため。src/select/remap.ts の alignOrder）
  if (existsSync(f)) {
    const order = alignOrder(team.mons.map((m: any) => m.species), JSON.parse(readFileSync(f, 'utf8')).team.species);
    if (order) { team.mons = order.map(i => team.mons[i]); if (team.ids) team.ids = order.map(i => team.ids[i]); }
  }
  const fresh: Saved = { party: party.id, partyKey: partyKey(party), showdown: SHOWDOWN, team: { rank: team.rank, season: team.season, species: team.mons.map((m: any) => m.species) }, ai: AI, ...emptyStats(), level: 0, done: false, games: 0, seconds: 0, updatedAt: '' };
  // パーティの一部を変えたとき：型が変わっていないポケモンだけの組の試合を引き継ぐ（src/select/remap.ts、tools/select/carry-lib.ts。2026-12-21 利用者の承認「いいよ」）
  const dir = `${OUT}/${party.id}`, name = f.slice(dir.length + 1), carry = loadCarry(dir, name), keys = monKeys(party.mons);
  const carried = (base: Saved, src: any): Saved => {
    const u = usableStats(src, carry, fresh.partyKey, keys, AI);
    if (!u || u.from === 'same' && !u.carried) return base;
    const games = u.n.reduce((a, b) => a + b, 0);
    console.log(`引き継ぎ：${f}（${u.from === 'mons' ? '表の1匹ずつの目印から写した' : '引き継ぎのファイルを足した'}。試合 ${base === fresh ? 0 : base.games} → ${games}）`);
    return { ...base, n: u.n, w: u.w, games, done: false, solution: undefined, carried: [...(base.carried ?? []), ...(u.carried ? [u.carried] : [])] };
  };
  if (!existsSync(f)) return carried(fresh, null);
  const s: Saved = JSON.parse(readFileSync(f, 'utf8'));
  // Showdown を上げて作り直す表（rebuild.json）：古い表を写して残し、空から作る
  const rb = rebuild.find(r => `${OUT}/${r.file}` === f);
  if (rb && s.showdown !== SHOWDOWN) {
    const old = f.replace(/\.json$/, `.showdown-${rb.before.slice(0, 7)}.json`);
    if (!existsSync(old)) writeFileSync(old, readFileSync(f, 'utf8'));
    console.log(`作り直し：${f}（${rb.reason}。古い表は ${old} に残した）`);
    return fresh;
  }
  // パーティを直した、または AI の設定を変えたときは作り直す
  if (s.ai?.iters !== AI.iters || s.ai?.n0 !== AI.n0 || (s.ai?.faint ?? 'random') !== AI.faint || (s.ai?.play ?? 'perfect') !== AI.play) { console.log(`作り直し：${f}（AI の設定が変わった）`); return carried(fresh, null); }
  if (s.partyKey !== partyKey(party)) { const c = carried(fresh, s); if (c === fresh) console.log(`作り直し：${f}（パーティが変わり、引き継げる試合がない）`); return c; }
  s.carried = s.carried ?? [];
  const c = carried(s, s);
  if (c !== s) return c;
  // 段階だけが違う：前の試合はそのまま使い、今の段階で続きから足す
  if (JSON.stringify(s.ai.levels) !== JSON.stringify(AI.levels)) { s.ai = AI; s.done = false; }
  return s;
}
// こちらが選べる行：メガストーンを持つポケモンがちょうど1匹の組だけ（いなければ全部）。src/select/table.ts の allowedRows
const rowsOf = (party: any) => allowedRows(i => !!PS.Dex.forFormat(FORMAT).items.get(party.mons[i]?.item ?? '').megaStone);
function save(s: Saved, party: any, team: any) {
  mkdirSync(`${OUT}/${party.id}`, { recursive: true });
  const st: TableStats = { n: s.n, w: s.w };
  const rows = rowsOf(party);
  if ((rows ?? [...Array(SIZE).keys()]).every(r => s.n.slice(r * SIZE, r * SIZE + SIZE).every(x => x > 0))) {
    const sol = solveTable(st, undefined, 0.01, rows);
    const top = (p: number[]) => p.map((x, i) => [i, Math.round(x * 1e4) / 1e4]).filter(([, x]) => x > 0);
    // rule：こちらの選べる行の決まり（mega1：メガストーンを持つポケモンがちょうど1匹の組だけ、all：全部）
    s.solution = { value: Math.round(sol.value * 1e4) / 1e4, row: top(sol.row), col: top(sol.col), rule: rows ? 'mega1' : 'all' };
  }
  s.updatedAt = new Date().toISOString();
  // 1匹ずつの型の目印：後でパーティの一部を変えたとき、変えていないポケモンの組の試合を引き継ぐため
  s.mons = monKeys(party.mons);
  // 相手の型の番号（data/meta/pool.json）：表の試合を相性の式の材料にするとき、相手の型を引くため（tools/meta/table-source.ts）
  // 画像から読んだ型をそのまま使う構築（EV-9b）は、一覧にない型なので、1匹ずつの目印を残す
  if (team.exact) s.team = { ...s.team, keys: monKeys(team.mons) };
  else if (team.ids) s.team = { ...s.team, ids: team.ids };
  if (!s.carried?.length) delete s.carried;
  writeFileSync(fileOf(party, team), JSON.stringify(s));
}

if (process.argv.includes('--status')) {
  // 作るべき表（全部の分担のぶん）が全部「終わり」か。作るべき表が0（検査を通る構築がない）も終わりとして止める（何もしない回を続けて予約しないため）
  const rows = items.map(({ party, team }) => { const st = load(party, team); const w = st.done ? nextWork(st, AI.n0, AI.levels, undefined, rowsOf(party)) : { done: false }; return { file: fileOf(party, team), weight: team.weight, done: !!w.done, games: st.games }; });
  const out = { source: SOURCE, round: SOURCE === 'env' ? ENV_ROUND : null, minWeight: SOURCE === 'env' ? null : META_MIN_WEIGHT, top: SOURCE === 'env' ? ENV_TOP : null, tables: rows.length, finished: rows.filter(r => r.done).length, done: rows.every(r => r.done), list: rows, at: new Date().toISOString() };
  const statusDir = SOURCE === 'env' ? 'data/env' : 'data/meta';
  mkdirSync(statusDir, { recursive: true });
  writeFileSync(`${statusDir}/tables.json`, JSON.stringify(out, null, 1) + '\n');
  console.log(`表 ${out.finished}/${out.tables} が終わり`);
  process.exit(0);
}
const workers: Worker[] = [];
const idle: Worker[] = [];
const ready = Array.from({ length: THREADS }, () => new Promise<void>(res => {
  const w = new Worker(new URL('./precompute-worker.ts', import.meta.url), { execArgv: ['--import', 'tsx'] });
  w.once('message', () => { idle.push(w); res(); });
  workers.push(w);
}));
await Promise.all(ready);

let totalGames = 0, errGames = 0;
for (const { party, team } of mine) {
  if (Date.now() > deadline) break;
  const s = load(party, team);
  // 選べる行の決まりを後から変えたとき（2026-11-28、メガ1匹の組だけ）に、保存した「終わり」の表も、決まりに合わせて解き直し、足りないマスがあれば続ける
  if (s.done) { const w = nextWork(s, AI.n0, AI.levels, undefined, rowsOf(party)); if (w.done) { if (s.solution && !s.solution.rule) { save(s, party, team); } continue; } s.done = false; }
  const label = `${party.name ?? party.id} 対 ${team.season === 'meta' ? `見つけた構築 ${team.rank}番` : team.season === 'env' ? `環境の構築 ${team.rank}番` : `${team.rank}位`}`;
  const ours = party.mons.map(plain), theirs = team.mons.map(plain);
  let tMark = Date.now();
  const addTime = () => { s.seconds += (Date.now() - tMark) / 1000; tMark = Date.now(); };
  let lastSave = Date.now(), gamesHere = 0;
  console.log(`始める：${label}（保存済みの試合 ${s.games}）`);
  while (Date.now() < deadline) {
    const work = nextWork(s, AI.n0, AI.levels, undefined, rowsOf(party));
    s.level = work.level;
    if (work.done) { s.done = true; break; }
    // 足りない試合を、マスの番号の順に並べて手伝いに配る。試合の種は「マスと、そのマスの何試合目か」で決める
    const jobs: { k: number; g: number }[] = [];
    for (const [k, need] of work.need) for (let i = 0; i < need; i++) jobs.push({ k, g: s.n[k] + i });
    await new Promise<void>(resolve => {
      let next = 0, running = 0;
      const pump = () => {
        while (idle.length && next < jobs.length && Date.now() < deadline) {
          const { k, g } = jobs[next++];
          const w = idle.pop()!;
          running++;
          w.once('message', (m: any) => {
            running--; idle.push(w);
            if (m.error) console.log(`試合のエラー：マス ${m.r},${m.c}：${m.error}`);
            else { if (m.errors) errGames++; const kk = m.r * SIZE + m.c; s.n[kk]++; s.w[kk] += m.v; s.games++; gamesHere++; totalGames++; }
            if (Date.now() - lastSave > SAVE_EVERY_MS) { addTime(); save(s, party, team); lastSave = Date.now(); console.log(`途中の保存：${label} 段階 ${s.level}、試合 ${s.games}`); }
            if ((next >= jobs.length || Date.now() >= deadline) && running === 0) resolve(); else pump();
          });
          w.postMessage({ id: next, play: AI.play, ours, theirs, r: Math.floor(k / SIZE), c: k % SIZE, iters: AI.iters, seed: (team.rank * 7919 + k * 104729 + g * 15485863 + (team.season === 'meta' ? 1540483477 : seasonCfg.seasonNumber === 7 ? 0 : seasonCfg.seasonNumber * 2654435761) + 1) >>> 0 });
        }
        if (running === 0) resolve();
      };
      pump();
    });
  }
  addTime();
  save(s, party, team);
  console.log(`${s.done ? '終わり' : '区切り'}：${label} 段階 ${s.level}、試合 ${s.games}（今回 ${gamesHere}）、勝率 ${s.solution?.value ?? '-'}`);
}
for (const w of workers) await w.terminate();
console.log(`今回の試合 ${totalGames}${errGames ? `（記録係などのエラーがあった試合 ${errGames}）` : ''}`);
