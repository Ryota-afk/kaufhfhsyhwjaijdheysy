// 見つけた構築の傾向（data/meta/prior.json、docs/plan.md の MT-4）が、実際の対戦の相手の型に合っているかを確かめる。
// 対戦記録（data/logs/*.json。学習から外した記録は除く）を、2つの推定で頭から当て直す：
//   あり：上位構築のデータ ＋ 見つけた構築の傾向（サイトと同じ。対戦記録から数えた割合は、同じ記録で答え合わせすることになるので入れない）
//   なし：上位構築のデータだけ
// 相手の技・持ち物が初めて見えるたびに、その直前の推定が「その技を持っている確率」「その持ち物の確率」をいくらと見ていたかを数える。
// 物差し：見えたものに与えた確率の平均（大きいほど良い）と、対数の外れ −ln(確率)（小さいほど良い。確率は0.001で下を切る）。
// 幅：記録を単位に引き直し（ブートストラップ、2000回）、「あり − なし」の95%の幅を出す。
// 見つけた構築の傾向で型の割合が変わるのは、見つけた構築に出てくる種族だけ。その種族の見えたものだけの数字も出す。
// 使い方：npx tsx tools/learn/meta-prior-check.ts [--boot 2000] [--meta data/meta/prior.json]
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { loadShowdown, FORMAT } from '../showdown/load.ts';
import { LEGACY_FORMAT } from '../../src/format.ts';
import { makeAnalyzer } from '../../src/battle/analyze.ts';

const arg = (name: string, d: string) => { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : d; };
const BOOT = Number(arg('boot', '2000')), META = arg('meta', 'data/meta/prior.json');
const json = (f: string) => JSON.parse(readFileSync(f, 'utf8'));
const toID = (s: string) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const PS = loadShowdown();
const dex = PS.Dex.forFormat(FORMAT);
const priors = json('data/priors/sets.json'), teams = json('data/seed/teams_m7.json'), selections = json('data/seed/selections_m7.json');
const meta = json(META);
const With = makeAnalyzer(PS, FORMAT, priors, teams, selections, null, meta);
const Without = makeAnalyzer(PS, FORMAT, priors, teams, selections, null, null);
const excluded = new Set<string>((existsSync('data/learn/excluded-logs.json') ? json('data/learn/excluded-logs.json') : []).map((x: any) => x.id));
const files = readdirSync('data/logs').filter(f => f.endsWith('.json')).sort().filter(f => !excluded.has(f.replace(/\.json$/, '')));

type Obs = { log: string; fmt: string; species: string; kind: 'move' | 'item'; what: string; pWith: number; pWithout: number; affected: boolean };
const obs: Obs[] = [];
const metaSpecies = new Set(Object.entries(meta.sets as Record<string, Record<string, number>>).filter(([, v]) => Object.values(v).some(x => x > 0)).map(([k]) => k));
const speciesId = (s: string) => priors.species[toID(s)] ? toID(s) : toID(dex.species.get(s).baseSpecies);
const moveP = (an: any, i: number, mv: string) => { for (const [k, p] of an.sets[i].moveProbabilities()) if (toID(k) === toID(mv)) return p as number; return 0; };
const itemP = (an: any, i: number, it: string) => (an.sets[i].marginal((c: any) => toID(c.item)).get(toID(it)) ?? 0) as number;

for (const f of files) {
  const doc = json(`data/logs/${f}`);
  const fmt = doc.format ?? LEGACY_FORMAT;
  const ans = [new With(doc.setup), new Without(doc.setup)];
  const seenMoves = doc.setup.oppSpecies.map(() => new Set<string>()), seenItem = doc.setup.oppSpecies.map(() => false);
  const look = (kind: 'move' | 'item', i: number, what: string) => {
    if (!what || i < 0) return;
    if (kind === 'move') { if (seenMoves[i].has(toID(what))) return; seenMoves[i].add(toID(what)); }
    else { if (seenItem[i]) return; seenItem[i] = true; }
    const p = ans.map(an => kind === 'move' ? moveP(an, i, what) : itemP(an, i, what));
    const sp = doc.setup.oppSpecies[i];
    obs.push({ log: doc.id, fmt, species: sp, kind, what, pWith: p[0], pWithout: p[1], affected: metaSpecies.has(speciesId(sp)) });
  };
  try {
    look('item', doc.start.oppLead, doc.start.oppItem);
    for (const an of ans) { an.start(doc.start); if (doc.startVisible) an.applyVisible(an.pos, doc.startVisible); }
    for (const step of doc.turns ?? []) {
      if (step.replace) {
        look('item', step.replace.oppTo ?? -1, step.replace.oppItem);
        for (const an of ans) an.replace(step.replace);
        continue;
      }
      const t = step.input, active = ans[0].oppOrder[ans[0].pos.sides[1].active];
      // 技は、ターンの初めに場にいたポケモンが使う。持ち物の発動は、交代したならその後のポケモン（近い見方）
      if (t.opp?.kind === 'move' && t.opp.move) look('move', active, t.opp.move);
      look('item', t.opp?.kind === 'switch' ? t.opp.to : active, t.oppItem);
      for (const [k, it] of Object.entries(t.oppItems ?? {})) look('item', Number(k), it as string);
      for (const an of ans) { an.record(t); if (step.visible) an.applyVisible(an.pos, step.visible); }
    }
  } catch (e: any) { console.log(`当て直しのエラー ${f}：${e?.message ?? e}`); if (process.env.DEBUG) console.log(e?.stack); }
}

const lg = (p: number) => -Math.log(Math.max(1e-3, p));
function summary(xs: Obs[], label: string) {
  if (!xs.length) { console.log(`${label}：見えたもの 0`); return null; }
  const m = (g: (o: Obs) => number, ys: Obs[]) => ys.reduce((a, o) => a + g(o), 0) / ys.length;
  const stat = (ys: Obs[]) => ({ pW: m(o => o.pWith, ys), pN: m(o => o.pWithout, ys), lW: m(o => lg(o.pWith), ys), lN: m(o => lg(o.pWithout), ys) });
  const s = stat(xs);
  // 記録を単位に引き直す
  const logs = [...new Set(xs.map(o => o.log))];
  const by = new Map(logs.map(l => [l, xs.filter(o => o.log === l)]));
  let st = 12345; const rand = () => { st = (st * 16807) % 2147483647; return st / 2147483647; };
  const dP: number[] = [], dL: number[] = [];
  for (let b = 0; b < BOOT; b++) {
    const ys = logs.flatMap(() => by.get(logs[Math.floor(rand() * logs.length)])!);
    const z = stat(ys); dP.push(z.pW - z.pN); dL.push(z.lW - z.lN);
  }
  const ci = (v: number[]) => { v.sort((a, b) => a - b); return [v[Math.floor(0.025 * v.length)], v[Math.ceil(0.975 * v.length) - 1]].map(x => x.toFixed(3)).join('〜'); };
  const r = (x: number) => x.toFixed(3);
  console.log(`${label}：見えたもの ${xs.length}（記録 ${logs.length}）`);
  console.log(`  与えた確率の平均  あり ${r(s.pW)}・なし ${r(s.pN)}・差 ${r(s.pW - s.pN)}（95%の幅 ${ci(dP)}）`);
  console.log(`  対数の外れ        あり ${r(s.lW)}・なし ${r(s.lN)}・差 ${r(s.lW - s.lN)}（95%の幅 ${ci(dL)}。小さいほど良い）`);
  return s;
}
console.log(`記録 ${files.length}（学習から外したもの ${excluded.size} を除く）。見つけた構築の傾向で型の割合が変わる種族 ${metaSpecies.size}`);
summary(obs, '全部');
summary(obs.filter(o => o.affected), '見つけた構築に出てくる種族だけ');
summary(obs.filter(o => o.affected && o.kind === 'move'), '　そのうち技');
summary(obs.filter(o => o.affected && o.kind === 'item'), '　そのうち持ち物');
summary(obs.filter(o => o.affected && o.fmt === FORMAT), '　そのうち今のルール（M-D）の記録');
console.log('見つけた構築に出てくる種族の、差の大きい見えたもの（あり − なし）：');
for (const o of obs.filter(o => o.affected).sort((a, b) => Math.abs(b.pWith - b.pWithout) - Math.abs(a.pWith - a.pWithout)).slice(0, 12))
  console.log(`  ${o.log} ${o.species} ${o.kind === 'move' ? '技' : '持ち物'} ${o.what}：あり ${o.pWith.toFixed(3)}・なし ${o.pWithout.toFixed(3)}`);
