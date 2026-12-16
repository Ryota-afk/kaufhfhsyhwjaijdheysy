// 相手の選出の予測の答え合わせ（docs/plan.md の OS-1）。今の予測とでたらめを、同じ正解データで比べ、docs/opp-eval.md に書く。
// 正解データ：
//   A. 対戦記録（data/logs）：相手の6匹、こちらの6匹、相手が実際に出したポケモン（見えた分）と先発。
//   B. 記事の基本選出（data/seed/selections_m7.json の base で3匹とも決まっているもの）：その構築を相手にしたときの「いつもの3匹」。
// 比べる予測：
//   でたらめ        ：3匹の組20通りが同じ確率
//   でたらめ（メガ1）：相手のメガストーン持ち（型の候補でいちばん多い持ち物）がちょうど1匹の組だけ、同じ確率
//   控えの予想      ：対戦中の控えの予想（src/infer/bench.ts の BenchModel。記事の選出の傾向。B では、その構築自身の記事を外して作る）
//   人の選び方      ：src/select/human.ts（docs/plan.md の OS-2）。記事の選出から学ぶ。B では、その構築（同じ6匹の構築も）を外して学ぶ
//   選出の画面      ：選出の画面の「読み合いで釣り合う相手の選び方」（保存した表、なければ近い構築からの見積もり。その場の試合は打たない）
// 物差し：正解の3匹に付けた確率、予測の上位3匹（1匹ずつの選ばれやすさの順）の当たり数、先発に付けた確率。
// 幅は、正解データを引き直して（3000回）出す。
// 使い方：npx tsx tools/select/opp-eval.ts [--write]
import { readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { loadShowdown, FORMAT } from '../showdown/load.ts';
import { BenchModel, ALL_TRIOS } from '../../src/infer/bench.ts';
import { fitPairModel, predictCell } from '../../src/select/model.ts';
import { solveTable, emptyStats, allowedRows, SIZE } from '../../src/select/table.ts';
import { pickOf } from '../../src/select/cell.ts';
import { partyKey } from '../../src/select/key.ts';
import { likelySet } from '../../src/select/likely.ts';
import { fitHuman, predictHuman, ruleTable, type HumanOpts } from '../../src/select/human.ts';
import { articleData, ctx as hctx, megaProb } from './human-data.ts';

const WRITE = process.argv.includes('--write');
const toID = (s: string) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const dex = loadShowdown().Dex.forFormat(FORMAT);
const isMegaItem = (item: string) => !!dex.items.get(item ?? '').megaStone;
const ja = JSON.parse(readFileSync('data/names/ja.json', 'utf8'));
const teams7 = JSON.parse(readFileSync('data/seed/teams_m7.json', 'utf8'));
const sels7 = JSON.parse(readFileSync('data/seed/selections_m7.json', 'utf8'));
const priors = JSON.parse(readFileSync('data/priors/sets.json', 'utf8'));
const tkey = (t: number[]) => [...t].sort((a, b) => a - b).join(',');

// 相手のメガストーン持ち：型の候補でいちばん多い持ち物がメガストーンか
const oppMega = (ids: string[]) => ids.map((id, i) => { const s = likelySet(priors.species?.[id]); return s && isMegaItem(s.item) ? i : -1; }).filter(i => i >= 0);

// パーティの過去の中身（git の履歴から）。対戦記録のこちらの6匹が、どの中身のときのものかを探し、その中身で作った表を使う
interface PartyVer { id: string; mons: any[]; key: string; at: number }
const versions: PartyVer[] = [];
for (const f of readdirSync('data/parties').filter(f => f.endsWith('.json') && f !== 'index.json')) {
  const id = f.replace(/\.json$/, '');
  const shas = execSync(`git log --format=%H,%ct -- data/parties/${f}`, { encoding: 'utf8' }).split('\n').filter(Boolean);
  for (const line of shas) {
    const [sha, ct] = line.split(',');
    try { const p = JSON.parse(execSync(`git show ${sha}:data/parties/${f}`, { encoding: 'utf8' })); versions.push({ id, mons: p.mons, key: partyKey(p.mons), at: Number(ct) * 1000 }); } catch { /* 読めない版は飛ばす */ }
  }
}
const sameMon = (m: any, b: any) => toID(m.species) === toID(b.species) && toID(m.item) === toID(b.item) && [...m.moves].map(toID).sort().join() === [...b.moves].map(toID).sort().join();
// 対戦記録の「こちら」は選出した3匹だけ。3匹を全部含む中身のうち、記録の時刻より前に保存された最後の版（なければ最初の版）
function versionOf(picked: any[], at: number): PartyVer | undefined {
  const ok = versions.filter(v => picked.every(m => v.mons.some(x => sameMon(x, m))));
  const before = ok.filter(v => v.at <= at).sort((a, b) => b.at - a.at);
  return before[0] ?? ok.sort((a, b) => a.at - b.at)[0];
}
// パーティの中身ごとの、保存した表（学びの材料）
const tablesOf = new Map<string, { species: string[]; stats: { n: number[]; w: number[] } }[]>();
function tablesFor(v: PartyVer) {
  const k = v.id + '|' + v.key;
  if (!tablesOf.has(k)) {
    const dir = `data/precomputed/${v.id}`;
    const list: any[] = [];
    if (existsSync(dir)) for (const f of readdirSync(dir).filter(f => /^(m\d+-)?\d+\.json$/.test(f))) {
      const s = JSON.parse(readFileSync(`${dir}/${f}`, 'utf8'));
      if (s.partyKey === v.key && s.games > 0) list.push({ species: s.team.species, stats: { n: s.n, w: s.w }, file: f });
    }
    tablesOf.set(k, list);
  }
  return tablesOf.get(k)!;
}

// 予測：3匹の組（key）→確率、と先発（番号）→確率
interface Pred { trio: Map<string, number>; lead: number[] }
const leadFromTrio = (d: Map<string, number>) => { const l = [0, 0, 0, 0, 0, 0]; for (const [k, v] of d) for (const i of k.split(',').map(Number)) l[i] += v / 3; return l; };
const uniformPred = (): Pred => { const d = new Map(ALL_TRIOS.map(t => [tkey(t), 1 / 20])); return { trio: d, lead: leadFromTrio(d) }; };
const uniformMegaPred = (megas: number[]): Pred => {
  const ok = ALL_TRIOS.filter(t => !megas.length || t.filter(i => megas.includes(i)).length === 1);
  const d = new Map(ALL_TRIOS.map(t => [tkey(t), ok.includes(t) ? 1 / ok.length : 0]));
  return { trio: d, lead: leadFromTrio(d) };
};
// 種族の選出に入る割合の出どころ（docs/plan.md の MT-4・EV-7）：見つけた構築（data/meta/prior.json）、今の環境（data/env/prior.json）
const metaRates = existsSync('data/meta/prior.json') ? JSON.parse(readFileSync('data/meta/prior.json', 'utf8')).rates : null;
const envRates = existsSync('data/env/prior.json') ? JSON.parse(readFileSync('data/env/prior.json', 'utf8')).rates : null;
function benchPred(opp: string[], ourIds: string[], excludeRank?: number, rates?: Record<string, number> | null): Pred {
  const m = new BenchModel(teams7, excludeRank === undefined ? sels7 : sels7.filter((s: any) => s.rank !== excludeRank), undefined, rates);
  const d = m.prior(opp, ourIds.map(id => ja.species[id] ?? id));
  return { trio: d, lead: leadFromTrio(d) };
}
/** 選出の画面と同じ計算：保存した表（相手の6匹と同じ種族の表）、なければ近い構築からの見積もりで、表を解いた相手の列の分布 */
function screenPred(v: PartyVer, oppSpecies: string[]): { pred: Pred; basis: string } | null {
  const list = tablesFor(v);
  if (!list.length) return null;
  const ids = oppSpecies.map(toID), sorted = [...ids].sort().join(',');
  const exact = list.find(t => t.species.map(toID).sort().join(',') === sorted);
  const allowed = allowedRows(i => isMegaItem(v.mons[i]?.item));
  let sol, order: string[], basis: string;
  if (exact) { sol = solveTable(exact.stats, undefined, 0.01, allowed); order = exact.species.map(toID); basis = '保存した表'; }
  else {
    const model = fitPairModel(list);
    sol = solveTable(emptyStats(), k => predictCell(model, oppSpecies, k), 0.01, allowed); order = ids; basis = `見積もり（表${list.length}個）`;
  }
  // 表の列の番号（表の種族の並び）→ 相手の6匹の並び
  const map = order.map(s => ids.indexOf(s));
  const trio = new Map(ALL_TRIOS.map(t => [tkey(t), 0]));
  const lead = [0, 0, 0, 0, 0, 0];
  sol.col.forEach((p, c) => { if (p <= 0) return; const pk = pickOf(c); const k = tkey(pk.trio.map(i => map[i])); trio.set(k, (trio.get(k) ?? 0) + p); lead[map[pk.lead]] += p; });
  return { pred: { trio, lead }, basis };
}

// 人の選び方（OS-2）。式の部品と強さは tools/select/human-cv.ts で決めたもの
const HUMAN_OPTS: HumanOpts = JSON.parse(process.env.HUMAN_OPTS ?? '{"pair":false}');
const art = articleData(teams7, sels7);
const humanFull = fitHuman(hctx, art.rows, ruleTable(hctx, art.rules), HUMAN_OPTS);
const humanLoo = new Map<string, ReturnType<typeof fitHuman>>();
function humanPred(team: string[], mega: number[], ours: string[], leaveGroup?: string): Pred {
  let m = humanFull;
  if (leaveGroup) { if (!humanLoo.has(leaveGroup)) humanLoo.set(leaveGroup, fitHuman(hctx, art.rows.filter(r => r.group !== leaveGroup), ruleTable(hctx, art.rules.filter(r => r.group !== leaveGroup)), HUMAN_OPTS)); m = humanLoo.get(leaveGroup)!; }
  const p = predictHuman(hctx, m, team, mega, ours);
  return { trio: p.trio, lead: p.lead };
}

// 物差し
interface Score { pTrio: number | null; pSeen: number; hits: number | null; pLead: number | null; leadTop: number | null }
function score(pred: Pred, seen: number[], lead: number | null, complete: boolean): Score {
  const marg = [0, 0, 0, 0, 0, 0]; for (const [k, v] of pred.trio) for (const i of k.split(',').map(Number)) marg[i] += v;
  // 同じ確率どうしは、どれが上に来るかを等しく分ける（番号の順にしない）
  const eps = 1e-9;
  const inTop = (vals: number[], k: number) => vals.map(p => { const above = vals.filter(q => q > p + eps).length, tie = vals.filter(q => Math.abs(q - p) <= eps).length; return Math.max(0, Math.min(tie, k - above)) / tie; });
  const top3w = inTop(marg, 3);
  let pSeen = 0; for (const [k, v] of pred.trio) { const t = k.split(',').map(Number); if (seen.every(i => t.includes(i))) pSeen += v; }
  const lt1 = inTop(pred.lead, 1);
  return { pTrio: complete ? pred.trio.get(tkey(seen)) ?? 0 : null, pSeen, hits: complete ? seen.reduce((a, i) => a + top3w[i], 0) : null, pLead: lead === null ? null : pred.lead[lead], leadTop: lead === null ? null : lt1[lead] };
}

// A. 対戦記録
interface Case { name: string; preds: Record<string, Pred | null>; seen: number[]; lead: number | null; complete: boolean; note: string }
const casesA: Case[] = [];
for (const f of readdirSync('data/logs').filter(f => f.endsWith('.json')).sort()) {
  const d = JSON.parse(readFileSync(`data/logs/${f}`, 'utf8'));
  const opp: string[] = d.setup.oppSpecies, ours: any[] = d.setup.ours;
  const lead: number | null = d.start?.oppLead ?? null;
  const seen = new Set<number>(); if (lead !== null) seen.add(lead);
  for (const t of d.turns) { const i = t.input ?? t; if (i.opp?.kind === 'switch' && i.opp.to !== undefined) seen.add(i.opp.to); if (i.after?.oppActive !== undefined) seen.add(i.after.oppActive); if (i.oppTo !== undefined) seen.add(i.oppTo); }
  const sv = [...seen].filter(x => x !== null && x !== undefined).sort();
  if (!sv.length) continue;
  const v = versionOf(ours, Date.parse(d.startedAt ?? d.endedAt ?? '') || Date.now());
  const sp = v ? screenPred(v, opp) : null;
  casesA.push({ name: f, seen: sv, lead, complete: sv.length === 3, note: `${d.partyName}${sp ? '・' + sp.basis : v ? '・表なし' : '・パーティの中身が見つからない'}`,
    preds: { 'でたらめ': uniformPred(), 'でたらめ（メガ1）': uniformMegaPred(oppMega(opp)), '控えの予想': benchPred(opp, (v?.mons ?? ours).map((m: any) => toID(m.species))), '控えの予想（見つけた構築）': metaRates ? benchPred(opp, (v?.mons ?? ours).map((m: any) => toID(m.species)), undefined, metaRates) : null, '控えの予想（今の環境）': envRates ? benchPred(opp, (v?.mons ?? ours).map((m: any) => toID(m.species)), undefined, envRates) : null, '人の選び方': humanPred(opp.map(toID), opp.map(id => megaProb(priors.species?.[toID(id)])), (v?.mons ?? ours).map((m: any) => toID(m.species))), '選出の画面': sp?.pred ?? null } });
}

// B. 記事の基本選出（3匹とも決まっているもの）。こちらは表のあるパーティの中身（その構築との表がある中身だけ）
const casesB: Case[] = [];
for (const sel of sels7) {
  const bases = (sel.base ?? []).filter((b: any) => b.slots.length === 3 && b.slots.every((s: any) => s.length === 1));
  if (!bases.length) continue;
  const team = teams7.find((t: any) => t.rank === sel.rank); if (!team) continue;
  const opp = team.mons.map((m: any) => toID(m.species));
  const trio = bases[0].slots.map((s: any) => s[0]).sort();
  const lead = bases[0].lead ?? null;
  // 表のあるパーティの中身のうち、この構築の表を持つもの
  const v = versions.find(x => tablesFor(x).some(t => t.species.map(toID).sort().join(',') === [...opp].sort().join(',')));
  const sp = v ? screenPred(v, team.mons.map((m: any) => m.species)) : null;
  casesB.push({ name: `M-7 ${sel.rank}位`, seen: trio, lead, complete: true, note: sp ? sp.basis : '表なし',
    preds: { 'でたらめ': uniformPred(), 'でたらめ（メガ1）': uniformMegaPred(team.mons.map((m: any, i: number) => isMegaItem(m.item) ? i : -1).filter((i: number) => i >= 0)), '控えの予想（その構築の記事を外す）': benchPred(opp, v ? v.mons.map((m: any) => toID(m.species)) : [], sel.rank), '控えの予想（見つけた構築、記事を外す）': metaRates ? benchPred(opp, v ? v.mons.map((m: any) => toID(m.species)) : [], sel.rank, metaRates) : null, '控えの予想（今の環境、記事を外す）': envRates ? benchPred(opp, v ? v.mons.map((m: any) => toID(m.species)) : [], sel.rank, envRates) : null, '人の選び方（その構築の記事を外す）': humanPred(opp, team.mons.map((m: any) => (isMegaItem(m.item) ? 1 : 0)), v ? v.mons.map((m: any) => toID(m.species)) : [], [...opp].sort().join(',')), '選出の画面': sp?.pred ?? null } });
}

// 外れの大きさ（3匹とも分かるときだけ）。ブライアー：20通りの組それぞれの（確率−正解なら1・違えば0）の2乗の和。小さいほど良い（0〜2）。
// 対数：正解の組（一部だけ見えたときは、見えたポケモンを全部含む組）の確率の自然対数。確率0は1%として数える。大きいほど良い。
// 「正解の組の確率の平均」は1つの組に全部を賭ける予測ほど得をする（外れても0で済む）が、この2つは外れた分を正しく罰する（どちらも確率を正直に出すのが得になる物差し）。
const brier = (p: Pred, seen: number[]) => { let s = 0; for (const [k, v] of p.trio) s += (v - (k === tkey(seen) ? 1 : 0)) ** 2; return s; };
const logS = (p: Pred, seen: number[]) => { let q = 0; for (const [k, v] of p.trio) { const t = k.split(',').map(Number); if (seen.every(i => t.includes(i))) q += v; } return Math.log(Math.max(q, 0.01)); };
// まとめ（引き直しで幅）
let seed = 5; const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
function summarize(cases: Case[], name: string) {
  const out: string[] = [];
  const names = [...new Set(cases.flatMap(c => Object.keys(c.preds)))];
  out.push(`### ${name}`, '', `正解データ ${cases.length}件（3匹とも分かる ${cases.filter(c => c.complete).length}件、先発が分かる ${cases.filter(c => c.lead !== null).length}件）`, '');
  out.push('| 予測 | 使えた件数 | 正解の3匹に付けた確率（平均） | 見えたポケモンを全部含む組の確率（平均） | 上位3匹の当たり数（平均、3が満点） | 先発に付けた確率（平均） | 先発の1位が当たった割合 | 正解の3匹の確率の95%の幅 | ブライアー（平均、3匹とも分かるとき、小さいほど良い） | 対数（平均、大きいほど良い） |', '|---|---|---|---|---|---|---|---|---|---|');
  for (const nm of names) {
    const rows = cases.map(c => c.preds[nm] ? score(c.preds[nm]!, c.seen, c.lead, c.complete) : null).filter(Boolean) as Score[];
    const avg = (xs: (number | null)[]) => { const v = xs.filter((x): x is number => x !== null); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : NaN; };
    const pt = rows.map(r => r.pTrio).filter((x): x is number => x !== null);
    const bs: number[] = []; for (let b = 0; b < 3000 && pt.length; b++) { let s = 0; for (let i = 0; i < pt.length; i++) s += pt[Math.floor(rnd() * pt.length)]; bs.push(s / pt.length); }
    bs.sort((a, b) => a - b);
    const pc = (x: number) => Number.isNaN(x) ? '—' : `${(x * 100).toFixed(1)}%`;
    out.push(`| ${nm} | ${rows.length} | ${pc(avg(rows.map(r => r.pTrio)))} | ${pc(avg(rows.map(r => r.pSeen)))} | ${Number.isNaN(avg(rows.map(r => r.hits))) ? '—' : avg(rows.map(r => r.hits)).toFixed(2)} | ${pc(avg(rows.map(r => r.pLead)))} | ${pc(avg(rows.map(r => r.leadTop)))} | ${bs.length ? `${pc(bs[75])}〜${pc(bs[2925])}` : '—'} | ${(() => { const v = cases.filter(c => c.preds[nm] && c.complete).map(c => brier(c.preds[nm]!, c.seen)); return v.length ? (v.reduce((a, b) => a + b, 0) / v.length).toFixed(3) : '—'; })()} | ${(() => { const v = cases.filter(c => c.preds[nm]).map(c => logS(c.preds[nm]!, c.seen)); return v.length ? (v.reduce((a, b) => a + b, 0) / v.length).toFixed(3) : '—'; })()} |`);
  }
  out.push('', '<details><summary>1件ずつ</summary>', '', '| 正解データ | もとにしたもの | ' + names.map(n => `${n}：正解の組／先発`).join(' | ') + ' |', '|---|---|' + names.map(() => '---|').join(''));
  for (const c of cases) out.push(`| ${c.name} | ${c.note} | ` + names.map(n => { const p = c.preds[n]; if (!p) return '—'; const s = score(p, c.seen, c.lead, c.complete); return `${s.pTrio === null ? `（${c.seen.length}匹だけ見えた：${(s.pSeen * 100).toFixed(0)}%）` : (s.pTrio * 100).toFixed(1) + '%'}／${s.pLead === null ? '—' : (s.pLead * 100).toFixed(0) + '%'}`; }).join(' | ') + ' |');
  out.push('', '</details>', '');
  return out.join('\n');
}
// 2つの予測の差（同じ正解データどうし）。3匹とも分かるときは正解の組の確率、一部だけ見えたときは見えたポケモンを全部含む組の確率
function paired(cases: Case[], a: string, b: string, label: string, kind: 'p' | 'brier' | 'log' = 'p') {
  const d: number[] = [];
  for (const c of cases) {
    const pa = c.preds[a], pb = c.preds[b]; if (!pa || !pb) continue;
    if (kind === 'brier') { if (c.complete) d.push(brier(pb, c.seen) - brier(pa, c.seen)); continue; }
    if (kind === 'log') { d.push(logS(pa, c.seen) - logS(pb, c.seen)); continue; }
    const sa = score(pa, c.seen, c.lead, c.complete), sb = score(pb, c.seen, c.lead, c.complete); d.push((sa.pTrio ?? sa.pSeen) - (sb.pTrio ?? sb.pSeen));
  }
  if (!d.length) return `| ${label} | 0 | — | — |`;
  const bs: number[] = []; for (let k = 0; k < 3000; k++) { let s = 0; for (let i = 0; i < d.length; i++) s += d[Math.floor(rnd() * d.length)]; bs.push(s / d.length); }
  bs.sort((x, y) => x - y);
  const pc = (x: number) => kind === 'p' ? `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}` : `${x >= 0 ? '+' : ''}${x.toFixed(3)}`;
  return `| ${label} | ${d.length} | ${pc(d.reduce((x, y) => x + y, 0) / d.length)} | ${pc(bs[75])}〜${pc(bs[2925])} |`;
}
const HB = '人の選び方（その構築の記事を外す）';
const pairedTable = ['### C. 人の選び方 − 選出の画面（同じ正解データどうしの差、ポイント）', '',
  '3匹とも分かるときは正解の組に付けた確率の差、一部だけ見えたときは見えたポケモンを全部含む組の確率の差。完成条件は、幅が0をまたがずに＋であること。', '',
  '| 正解データ | 件数 | 差の平均 | 95%の幅 |', '|---|---|---|---|',
  paired(casesA, '人の選び方', '選出の画面', 'A. 対戦記録'),
  paired(casesB, HB, '選出の画面', 'B. 記事の基本選出'),
  paired([...casesA.map(c => ({ ...c, preds: { h: c.preds['人の選び方'], s: c.preds['選出の画面'] } })), ...casesB.map(c => ({ ...c, preds: { h: c.preds[HB], s: c.preds['選出の画面'] } }))], 'h', 's', 'A と B を合わせる'),
  '', '外れを罰する物差しでの差（どちらも＋なら人の選び方が良い）。ブライアーは3匹とも分かるときだけ（選出の画面の外れの大きさ − 人の選び方の外れの大きさ）。対数は人の選び方 − 選出の画面。', '',
  '| 正解データ | 件数 | ブライアーの差 | 95%の幅 |', '|---|---|---|---|',
  paired(casesA, '人の選び方', '選出の画面', 'A. 対戦記録', 'brier'),
  paired(casesB, HB, '選出の画面', 'B. 記事の基本選出', 'brier'),
  '', '| 正解データ | 件数 | 対数の差 | 95%の幅 |', '|---|---|---|---|',
  paired(casesA, '人の選び方', '選出の画面', 'A. 対戦記録', 'log'),
  paired(casesB, HB, '選出の画面', 'B. 記事の基本選出', 'log'),
  '', `人の選び方の式の設定：${JSON.stringify(HUMAN_OPTS)}`, ''].join('\n');
const report = [
  '# 相手の選出の予測の答え合わせ（tools/select/opp-eval.ts）', '',
  `作った日：${new Date().toISOString().slice(0, 10)}。docs/plan.md の OS-1。`, '',
  '正解の3匹に付けた確率：予測が、相手が実際に出した3匹の組に付けた確率。3匹の組は20通りなので、でたらめは5%。',
  '上位3匹の当たり数：1匹ずつ「選出に入る確率」を出し、上の3匹のうち実際に出たのが何匹か。でたらめなら平均1.5。',
  '選出の画面の予測は、その場の試合を打たない（保存した表、または近い構築からの見積もりだけ）。', '',
  summarize(casesA, 'A. 対戦記録（相手が実際に出したポケモン）'),
  summarize(casesB, 'B. 記事の基本選出（その構築の「いつもの3匹」）'),
  pairedTable,
].join('\n');
console.log(report);
if (WRITE) { writeFileSync('docs/opp-eval.md', report + '\n'); console.error('docs/opp-eval.md に書いた'); }
