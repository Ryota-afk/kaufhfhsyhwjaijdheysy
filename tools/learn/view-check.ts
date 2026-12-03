// src/learn/viewer.ts の確かめ：無作為に打つ試合で、p1・p2 の両方の側に、それぞれ見えることだけを記録係に入れ、
// 相手の本当の型が推定から消えないか、記録係が止まらないかを見る。
// 使い方：npx tsx tools/learn/view-check.ts [試合数=20] [種=1]
import { readFileSync } from 'node:fs';
import { loadShowdown, FORMAT } from '../showdown/load.ts';
import { makeRunner } from '../../src/engine/runner.ts';
import { makeAnalyzer } from '../../src/battle/analyze.ts';
import { sideTurnInput, revealFoe, shownFoe, foeBeforeOf, illusionTurn, type SideView } from '../../src/learn/viewer.ts';
import { remapIllusion } from '../../src/battle/illusion.ts';
import { loadSmogon, parseSpread } from '../season/smogon.ts';
import { calcStat } from '../../src/party/model.ts';
import type { Action, Position, StatusID } from '../../src/engine/position.ts';

const GAMES = Number(process.argv[2] ?? 20), SEED = Number(process.argv[3] ?? 1);
const PS = loadShowdown(); const dex = PS.Dex.forFormat(FORMAT); const Runner = makeRunner(PS, FORMAT);
const priors = JSON.parse(readFileSync('data/priors/sets.json', 'utf8'));
const teams = JSON.parse(readFileSync('data/seed/teams_m7.json', 'utf8'));
const selections = JSON.parse(readFileSync('data/seed/selections_m7.json', 'utf8'));
const Analyzer = makeAnalyzer(PS, FORMAT, priors, teams, selections);
const validator = PS.TeamValidator.get(FORMAT);
// TEAMSFILE：試合に使う構築のファイル（既定は上位構築）。M-D の確かめは tools/compare/md-teams.ts の .build/md-teams.json（2026-12-02）
const okTeams = (process.env.TEAMSFILE ? JSON.parse(readFileSync(process.env.TEAMSFILE, 'utf8')) : teams).filter((t: any) => !validator.validateTeam(t.mons.map((m: any) => ({ ...m, name: '', level: 50, ivs: { hp: 31, atk: 31, def: 31, spa: 31, spd: 31, spe: 31 } }))));
const toID = (s: string) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
let st = SEED * 977 + 5; const rand = () => { st = (st * 16807) % 2147483647; return st / 2147483647; };
const pick3 = () => [0, 1, 2, 3, 4, 5].sort(() => rand() - 0.5).slice(0, 3);
const setOf = (m: any) => ({ species: m.species, item: toID(m.item), ability: toID(m.ability), nature: m.nature, evs: m.evs, moves: m.moves.map(toID) });
// SMOGONSPREAD=1：各ポケモンの性格と能力ポイントを、Smogon の統計の使われ方の割合（全部の配分）で選び直す（上位構築にない雑多な型の相手で、
// 配分の推定の当たり具合を測るため。持ち物・技・特性は上位構築のまま）。このときは「本当の型が消えたか」は数えない（本当の型が上位構築の型ではないため）
const SMOGON_SPREAD = !!process.env.SMOGONSPREAD;
// MIXTEAMS=1：各パーティを、上位構築のポケモンを1匹ずつ寄せ集めて作る（種族も持ち物も重ならない。規則の検査を通るまで作り直す）。
// 上位構築をそのまままねていない相手で、パーティ単位の推定（持ち物は1チーム1つまで等）が効くか・悪くならないかを測るため（2026-12-02）
const MIX_TEAMS = !!process.env.MIXTEAMS;
function mixTeam(): any {
  for (let tries = 0; tries < 200; tries++) {
    const mons: any[] = [];
    for (let k = 0; k < 60 && mons.length < 6; k++) {
      const t = okTeams[Math.floor(rand() * okTeams.length)], m = t.mons[Math.floor(rand() * t.mons.length)];
      const base = dex.species.get(m.species).baseSpecies;
      if (mons.some(x => dex.species.get(x.species).baseSpecies === base || toID(x.item) === toID(m.item))) continue;
      mons.push(m);
    }
    if (mons.length < 6) continue;
    if (validator.validateTeam(mons.map((m: any) => ({ ...m, name: '', level: 50, ivs: { hp: 31, atk: 31, def: 31, spa: 31, spd: 31, spe: 31 } })))) continue;
    return { rank: -1, mons };
  }
  throw new Error('寄せ集めのパーティを作れなかった');
}
const smogonStats: Map<string, any> = SMOGON_SPREAD ? loadSmogon(JSON.parse(readFileSync('data/season/current.json', 'utf8')).smogon) : new Map();
const resample = (m: any) => {
  const sm = smogonStats.get(toID(dex.species.get(m.species).name)) ?? smogonStats.get(toID(dex.species.get(m.species).baseSpecies));
  if (!sm) return m;
  const ent = Object.entries(sm.spreads as Record<string, number>); const tot = ent.reduce((a, x) => a + x[1], 0);
  let r = rand() * tot; for (const [k, w] of ent) { r -= w; if (r <= 0) { const p = parseSpread(k); return { ...m, nature: dex.natures.get(p.nature).name, evs: p.evs }; } }
  return m;
};
let lost = [0, 0], errors = [0, 0], turns = 0, illusionFixes = 0;
// 推定の当たり具合（試合の終わりに、見えた相手のポケモンごと）：本当の持ち物・本当の性格と能力ポイント・本当の技に乗っている確率の平均
const acc = { n: 0, item: 0, spread: 0, move: 0, itemTop: 0, spreadTop: 0, statErr: 0, statN: 0 };
// 能力の実数（レベル50）：配分の推定の「ずれ」を、6つの能力の実数の差（確率で重みをつけた平均）で測る（ダメージが同じになる配分は手がかりで見分けられないので、配分がぴったり同じかより意味がある）
const statsOf = (species: string, nature: string, evs: any) => { const sp = dex.species.get(species); const n = dex.natures.get(nature); return (['hp', 'atk', 'def', 'spa', 'spd', 'spe'] as const).map(k => calcStat(k, sp.baseStats[k], evs[k] ?? 0, n.plus, n.minus)); };
const clue = { toOpp: { hit: 0, used: 0 }, fromOpp: { hit: 0, used: 0 } };
for (let g = 0; g < GAMES; g++) {
  let T = [okTeams[Math.floor(rand() * okTeams.length)], okTeams[Math.floor(rand() * okTeams.length)]];
  if (MIX_TEAMS) T = [mixTeam(), mixTeam()];
  if (SMOGON_SPREAD) T = T.map((t: any) => ({ ...t, mons: t.mons.map(resample) }));
  const idx = [pick3(), pick3()];
  const sets = [0, 1].map(s => idx[s].map(i => setOf(T[s].mons[i])));
  const pos: Position = { sides: [0, 1].map(s => ({ mons: sets[s].map(x => ({ set: x, hp: 999, status: '' as StatusID })), active: 0 })) as any };
  const truth = new Runner(pos, g + 1, true); const b = truth.battle;
  const views: SideView[] = [0, 1].map(s => ({ side: s as 0 | 1, mySets: sets[s], foeSpecies: T[1 - s].mons.map((m: any) => dex.species.get(m.species).name), foeIdx: idx[1 - s] }));
  const setups = [0, 1].map(s => ({ ours: sets[s], ourLead: 0, oppSpecies: views[s].foeSpecies, ourTeamJa: T[s].mons.map((m: any) => m.jp) }));
  const ans = setups.map(su => new Analyzer(su));
  // 記録（イリュージョンが解けたら書き換えて当て直すため）。先発は画面に見える姿（化けていれば化けた姿）
  const hist = [0, 1].map(() => ({ start: null as any, turns: [] as any[] }));
  // 正体が分からないまま、ゾロアークに化けられたポケモン（相手の6匹の番号）。利用者にも分からないので「本当の型が消えた」に数えない
  const impersonated = [new Set<number>(), new Set<number>()];
  const idxOfShown = (s: number, p: any) => views[s].foeSpecies.findIndex((n: string) => dex.species.get(n).baseSpecies === p.baseSpecies.baseSpecies);
  [0, 1].forEach(s => { const fd = shownFoe(b, s as 0 | 1); const r = revealFoe(dex, b.log, s as 0 | 1, fd.species.name); hist[s].start = { oppLead: idxOfShown(s, fd), oppAbility: r.ability, oppItem: r.item ?? r.seen }; ans[s].start(hist[s].start); });
  for (let t = 0; t < 40 && !b.ended; t++) {
    const l = [truth.legalActions(0), truth.legalActions(1)];
    const foeBefore = [b.sides[1].active[0], b.sides[0].active[0]];
    const befores = [foeBeforeOf(b, 0), foeBeforeOf(b, 1)];
    const from = b.log.length, turnBefore = b.turn;
    let a: (Action | null)[] = [null, null];
    for (let tries = 0; tries < 8 && b.turn === turnBefore && !b.ended; tries++) {
      a = l.map(x => x.length ? x[Math.floor(rand() * x.length)] : null);
      for (const sd of b.sides) if (sd.activeRequest && !sd.activeRequest.wait) sd.choice = { cantUndo: false, error: '', actions: [], forcedSwitchesLeft: 0, forcedPassesLeft: 0, switchIns: new Set(), zMove: false, mega: false, ultra: false, dynamax: false, terastallize: false };
      truth.play(a[0], a[1]);
    }
    if (b.turn === turnBefore && !b.ended) break;
    if (b.ended) break;
    const lines = (b.log as string[]).slice(from);
    turns++;
    for (const s of [0, 1]) {
      try {
        // イリュージョンが解けた：前のターンから化けて場にいたなら、今の場に出たときからの記録をゾロアークの番号に書き換えて当て直してから、
        // このターンを入れる（サイトのボタンと同じ）。解ける前の行の化けた名前は、本当の名前に読み替える
        const ill = illusionTurn(dex, lines, s as 0 | 1, befores[s], views[s].foeSpecies);
        if (ill.remapTo >= 0) {
          const d = ans[s].oppOrder[ans[s].pos.sides[1].active];
          if (d !== ill.remapTo) { remapIllusion(hist[s], d, ill.remapTo); ans[s] = new Analyzer(setups[s]); ans[s].start(hist[s].start); for (const st of hist[s].turns) ans[s].record(st.input); illusionFixes++; impersonated[s].delete(d); }
        }
        const lines2 = ill.lines;
        const inp = sideTurnInput(dex, b, views[s], lines2, a[s], a[1 - s], foeBefore[s]);
        hist[s].turns.push({ input: inp });
        ans[s].record(inp);
        const fd = shownFoe(b, s as 0 | 1);
        if (b.sides[1 - s].active[0]?.illusion && fd) impersonated[s].add(idxOfShown(s, fd));
      } catch (e: any) { errors[s]++; console.log(`試合${g} 側${s + 1}：${e.message}`); }
      for (const [k, i] of idx[1 - s].entries()) {
        if (!ans[s].opp[i].seen) continue;
        // 相手がイリュージョンで化けている間は、化けた先のポケモンの推定が乱れても数えない（利用者にも分からない。解けたら書き換えて当て直す）
        if (b.sides[1 - s].active[0]?.illusion || impersonated[s].has(i)) continue;
        const ts = T[1 - s].mons[i];
        const post = ans[s].sets[i].posterior();
        // 特性も合わせる（2026-12-03：M-8 を取り込むと、特性だけが違う型が先に並び、別の型を本当の型と取り違えた）
        let ci = ans[s].sets[i].cands.findIndex((c: any) => !c.generic && toID(c.item) === toID(ts.item) && toID(c.ability) === toID(ts.ability) && toID(c.nature) === toID(ts.nature) && JSON.stringify(c.evs) === JSON.stringify(ts.evs) && c.moves.every((m: string) => ts.moves.map(toID).includes(toID(m))));
        // TEAMSFILE の構築は「それ以外の型」から作ってある：持ち物・特性・性格・能力ポイントが同じで、技が候補に入っている generic の型（確率が残っているものを優先）
        if (ci < 0 && process.env.TEAMSFILE) {
          const m = ans[s].sets[i].cands.map((c: any, k: number) => (c.generic && toID(c.item) === toID(ts.item) && toID(c.ability) === toID(ts.ability) && toID(c.nature) === toID(ts.nature) && JSON.stringify(c.evs) === JSON.stringify(ts.evs) && ts.moves.every((mv: string) => c.pool.map(toID).includes(toID(mv)))) ? k : -1).filter((k: number) => k >= 0);
          ci = m.find((k: number) => post && post[k] > 0) ?? m[0] ?? -1;
        }
        if (!SMOGON_SPREAD && (!post || ci < 0 || post[ci] <= 0)) { lost[s]++;
          // DUMP=1：消えた試合の記録（そのターンまで）を1回だけ出す（原因を調べるため）
          if (process.env.DUMP && !(globalThis as any).__shown?.has(g)) { ((globalThis as any).__shown ??= new Set()).add(g); console.log('LOG 試合' + g + ' ターン' + t + '\n' + b.log.filter((l: string) => !l.startsWith('|split') && !l.startsWith('|t:')).join('\n')); console.log('SETS', JSON.stringify(sets)); }
          if (lost[s] <= Number(process.env.SHOW ?? 3)) { const c = ci >= 0 ? ans[s].sets[i].cands[ci] : null; console.log(`試合${g} ターン${t} 側${s + 1}：${ts.species} の本当の型が消えた（${k}）［持ち物 ${ts.item}、最初の確率 ${c?.prior?.toExponential(2)}、手がかりの後 ${(ans[s].sets[i] as any).posteriorBase()?.[ci]?.toExponential(2)}、パーティの持ち物の係数 ${(ans[s].sets[i] as any).itemFactor?.get(c?.item)}］：` + (c ? ans[s].sets[i].clues.map((cl: any) => `${cl.label}=${cl.like(c).toFixed(3)}`).join(' / ') : '候補にない')); } }
      }
    }
  }
  // 試合の終わりの推定の当たり具合と、ダメージの手がかりの数え
  for (const s of [0, 1]) {
    for (const k of ['toOpp', 'fromOpp'] as const) { clue[k].hit += ans[s].clueCount[k].hit; clue[k].used += ans[s].clueCount[k].used; }
    for (const i of idx[1 - s]) {
      if (!ans[s].opp[i].seen) continue;
      const ts = T[1 - s].mons[i], set = ans[s].sets[i];
      if (!set.posterior()) continue;
      const items = set.marginal((c: any) => toID(c.item)), spreads = set.marginal((c: any) => `${c.nature} ${JSON.stringify(c.evs)}`), moves = set.moveProbabilities();
      const tItem = toID(ts.item), tSpread = `${ts.nature} ${JSON.stringify(ts.evs)}`;
      const top = (m: Map<string, number>) => [...m.entries()].sort((x, y) => y[1] - x[1])[0]?.[0];
      acc.n++; acc.item += items.get(tItem) ?? 0; acc.spread += spreads.get(tSpread) ?? 0;
      acc.itemTop += top(items) === tItem ? 1 : 0; acc.spreadTop += top(spreads) === tSpread ? 1 : 0;
      { const post = set.posterior()!; const truthStats = statsOf(ts.species, ts.nature, ts.evs); let e = 0;
        set.cands.forEach((c: any, k: number) => { if (!post[k]) return; const st = statsOf(ts.species, c.nature, c.evs); e += post[k] * st.reduce((a: number, v: number, j: number) => a + Math.abs(v - truthStats[j]), 0) / 6; });
        acc.statErr += e; acc.statN++; }
      const mv = [...moves.entries()]; acc.move += ts.moves.reduce((a: number, m: string) => a + (mv.find(([k]) => toID(k) === toID(m))?.[1] ?? 0), 0) / ts.moves.length;
    }
  }
}
const pc = (x: number) => (100 * x).toFixed(1);
console.log(`当たり具合（見えた相手 ${acc.n} 匹、試合の終わり）：本当の持ち物の確率 平均${pc(acc.item / acc.n)}%（いちばん高い候補だった ${pc(acc.itemTop / acc.n)}%）、本当の性格と能力ポイント 平均${pc(acc.spread / acc.n)}%（いちばん高い ${pc(acc.spreadTop / acc.n)}%）、本当の技 平均${pc(acc.move / acc.n)}%。ダメージの手がかりに使った割合：こちら→相手 ${clue.toOpp.used}/${clue.toOpp.hit}（${pc(clue.toOpp.used / clue.toOpp.hit)}%）、相手→こちら ${clue.fromOpp.used}/${clue.fromOpp.hit}（${pc(clue.fromOpp.used / clue.fromOpp.hit)}%）`);
if (process.env.ACCJSON) console.log('ACC ' + JSON.stringify({ acc, clue, lost }));
if (illusionFixes) console.log(`イリュージョンが解けて記録を書き換えた回数 ${illusionFixes}`);
console.log(`試合 ${GAMES}、ターン ${turns}。本当の型が消えた回数：p1側 ${lost[0]}、p2側 ${lost[1]}。記録係のエラー：p1側 ${errors[0]}、p2側 ${errors[1]}`);
