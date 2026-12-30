// 毎日の環境の1回（docs/plan.md EV-4）。
// 1. 今日の種族の使われ方（data/env/usage.json、ゲーム内の順位から見積もり）に合わせて、構築の使われ方を現実に寄せる（今の環境）。
// 2. 確かめ（data/env/backtest.json）で決めた速さ η で、7日分回す（7日後の予想）。η＝0 なら今の環境のまま。
// 3. 7日後の予想に勝つ構築を探して、集まりに足す（data/env/extra.json）。探す出発点は、今の環境で多い構築と、でたらめな構築。
//    足した構築は、次の回から集まり（tools/env/teams.ts）に入り、勝てば回したときに増える。
// 書くもの：data/env/state.json（今の環境と7日後の予想の、構築と種族の使われ方）、data/env/extra.json（足した構築）。
// 使い方：npx tsx tools/env/evolve.ts [--add 3] [--restarts 8]
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { loadEnv } from './common.ts';
import { computeV } from './vmatrix.ts';
import { tilt, replicatorStep, marginals } from '../../src/env/dynamics.ts';
import { rankShare } from '../../src/env/usage.ts';
import { boostUsage } from '../../src/env/sightings.ts';
import { loadSightings, loadSns } from './teams.ts';
import { bestResponse, legalTeam } from '../../src/meta/search.ts';
import { teamKey } from '../../src/env/teams.ts';
import { loadShowdown, FORMAT } from '../showdown/load.ts';
import { makeTableTargets } from './table-targets.ts';

const arg = (k: string, d: string) => { const i = process.argv.indexOf('--' + k); return i >= 0 ? process.argv[i + 1] : d; };
const ADD = Number(arg('add', '3')), RESTARTS = Number(arg('restarts', '8')), AHEAD = 7;

/** 使われ方の「実効的な数」：exp(エントロピー)。全部同じ重みなら構築の数、1つに集まれば1 */
export function effectiveCount(x: ArrayLike<number>): number {
  let h = 0;
  for (let i = 0; i < x.length; i++) if (x[i] > 0) h -= x[i] * Math.log(x[i]);
  return Math.exp(h);
}

async function main() {
  const env = loadEnv();
  const n = env.teams.length, S = env.species.length;
  const usage = JSON.parse(readFileSync('data/env/usage.json', 'utf8'));
  const u = new Float64Array(S).fill(rankShare(1e9, env.rankTable));
  // 手で入れた流行りと Bluesky の構築（最近 SIGHT_DAYS 日）で、種族の使われ方を上げる（EV-10・EV-8）
  const uMap = new Map<string, number>(usage.usage.map((r: any) => [r.id, r.share]));
  const boosted = boostUsage(uMap, [...loadSightings(), ...loadSns()], env.rankTable, usage.date);
  for (const [id, share] of uMap) { const s = env.spIndex.get(id); if (s !== undefined) u[s] = share; }
  for (const [id, [a, b]] of boosted) console.log(`手で入れた流行り：${id} の使われ方 ${a.toFixed(3)} → ${b.toFixed(3)}`);
  const eta = existsSync('data/env/backtest.json') ? Number(JSON.parse(readFileSync('data/env/backtest.json', 'utf8')).adoptEta ?? 0) : 0;
  const V = await computeV(env.teams.map(t => t.ids), { log: true });
  const xNow = tilt(env.p0, env.teamSp, u);
  let xFut = xNow;
  for (let t = 0; t < AHEAD; t++) xFut = replicatorStep(V, n, xFut, eta);
  const mNow = marginals(xNow, env.teamSp, S), mFut = marginals(xFut, env.teamSp, S);

  // 7日後の予想に勝つ構築を探す。相手は予想の多い順に上位60構築（重みは合計1に直す）
  const order = [...xFut.keys()].sort((a, b) => xFut[b] - xFut[a]);
  const top = order.slice(0, 60);
  const opp = top.map(i => env.teams[i].ids);
  const ow = top.map(i => xFut[i]); const owt = ow.reduce((a, b) => a + b, 0); const oww = ow.map(v => v / owt);
  const model = JSON.parse(readFileSync('data/meta/model.json', 'utf8'));
  const PS = loadShowdown();
  const validator = PS.TeamValidator.get(FORMAT);
  const IVS = { hp: 31, atk: 31, def: 31, spa: 31, spd: 31, spe: 31 };
  const valid = (t: number[]) => legalTeam(env.pool, t) && !validator.validateTeam(t.map(id => { const s = env.pool[id]; return { name: '', species: s.species, item: s.item, ability: s.ability, nature: s.nature, evs: s.evs, ivs: IVS, moves: s.moves, level: 50 }; }) as any);
  const date = usage.date;
  let st = (Number(date.replace(/-/g, '')) * 7919) >>> 0 || 1;
  const rand = () => { st = (st * 1664525 + 1013904223) >>> 0; return st / 4294967296; };
  const have = new Set(env.teams.map(t => teamKey(t.ids)));
  const found: { ids: number[]; value: number; from: string }[] = [];
  for (let k = 0; k < RESTARTS; k++) {
    // 半分は今の環境で多い構築から（流行りの構築を少し変える）、残りはでたらめな構築から
    const startIdx = k < RESTARTS / 2 ? order[k] : -1;
    const r = bestResponse(model, env.pool, opp, oww, rand, startIdx >= 0 ? { start: env.teams[startIdx].ids } : {});
    const key = teamKey(r.team);
    if (have.has(key) || !valid(r.team)) continue;
    have.add(key);
    found.push({ ids: r.team, value: r.value, from: startIdx >= 0 ? `${env.teams[startIdx].src} ${env.teams[startIdx].ref} から` : 'でたらめな構築から' });
  }
  found.sort((a, b) => b.value - a.value);
  const extraFile = 'data/env/extra.json';
  const extra = existsSync(extraFile) ? JSON.parse(readFileSync(extraFile, 'utf8')) : { note: '環境を回す仕組みで足した構築（tools/env/evolve.ts）。ids は data/meta/pool.json の型の番号。value は足した日の7日後の予想に対する勝率（相性の式）', teams: [] };
  for (const f of found.slice(0, ADD)) extra.teams.push({ date, ids: f.ids, value: Number(f.value.toFixed(4)), from: f.from });

  const sp = (i: number) => env.teams[i].ids.map(id => env.pool[id].species);
  const keep = [...new Set([...order.slice(0, 300), ...[...xNow.keys()].sort((a, b) => xNow[b] - xNow[a]).slice(0, 300)])];
  const state = {
    note: '今の環境（now：今日の種族の使われ方に寄せた構築の使われ方）と、7日後の予想（future：η の速さで7日回した）。teams は多い構築（どちらかで上位300）、species は種族の「構築に入る割合」',
    date, season: usage.season, eta, ahead: AHEAD, teamsInPool: n,
    boosted: [...boosted].map(([id, [before, after]]) => ({ id, before: Number(before.toFixed(4)), after: Number(after.toFixed(4)) })),
    effectiveNow: Number(effectiveCount(xNow).toFixed(1)), effectiveFuture: Number(effectiveCount(xFut).toFixed(1)),
    added: found.slice(0, ADD).map(f => ({ species: f.ids.map(id => env.pool[id].species), value: Number(f.value.toFixed(4)), from: f.from })),
    teams: keep.map(i => ({ ids: env.teams[i].ids, species: sp(i), src: env.teams[i].src, ref: env.teams[i].ref, now: Number(xNow[i].toFixed(6)), future: Number(xFut[i].toFixed(6)) })).sort((a, b) => b.future - a.future),
    species: env.species.map((id, s) => ({ id, now: Number(mNow[s].toFixed(4)), future: Number(mFut[s].toFixed(4)) })).filter(r => r.now >= 0.005 || r.future >= 0.005).sort((a, b) => b.future - a.future),
  };
  mkdirSync('data/env', { recursive: true });
  writeFileSync('data/env/state.json', JSON.stringify(state) + '\n');
  writeFileSync(extraFile, JSON.stringify(extra) + '\n');
  // 選出の表を作る相手（docs/plan.md EV-6・EV-6b）：前の回の表が全部終わったとき（またはまだないとき）だけ作り直す
  const tgFile = 'data/env/table-targets.json', tbFile = 'data/env/tables.json';
  const tg = existsSync(tgFile) ? JSON.parse(readFileSync(tgFile, 'utf8')) : null;
  const tb = existsSync(tbFile) ? JSON.parse(readFileSync(tbFile, 'utf8')) : null;
  if (!tg || (tb?.done && tb.round === tg.round)) {
    // 多い順に加えて、表の足りない種族を含む構築を足す（EV-6b。tools/env/table-targets.ts）
    const t0 = Date.now();
    const { teams, cover } = makeTableTargets(env.teams, id => env.pool[id].species, xNow, xFut,
      env.species.map((id, s) => ({ id, share: Math.max(mNow[s], mFut[s]) })), valid);
    writeFileSync(tgFile, JSON.stringify({ note: '選出の表を作る相手（tools/select/precompute.ts --source env）。前の回の表が全部終わったときだけ作り直す。why：seen は画像から型まで読めた構築（mons の型をそのまま使う）、weight は使われ方の多い順、cover は表の足りない種族を含む構築', round: date, cover, teams }) + '\n');
    console.log(`選出の表を作る相手を作り直した（${date}、${teams.length}構築。うち画像から型まで読めた構築 ${cover.seen}、表の足りない種族のため ${cover.picks}。${((Date.now() - t0) / 1000).toFixed(0)}秒）`);
    console.log(`  表が${cover.k}個に足りない環境の種族：前 ${cover.lowBefore.length} → この回の表ができたあと ${cover.short.length}（${cover.short.join('・')}）。候補の構築にいない種族：${cover.uncovered.join('・') || 'なし'}`);
  } else console.log(`選出の表を作る相手はそのまま（${tg.round}。表 ${tb?.finished ?? 0}/${tb?.tables ?? '?'}）`);
  console.log(`η ${eta}、実効的な構築の数 今 ${state.effectiveNow} → 7日後 ${state.effectiveFuture}、足した構築 ${state.added.length}`);
  for (const a of state.added) console.log(`  ${a.species.join('・')}（${a.value}、${a.from}）`);
}

main().catch(e => { console.error(e); process.exit(1); });
