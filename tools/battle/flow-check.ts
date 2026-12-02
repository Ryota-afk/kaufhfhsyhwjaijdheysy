// 対戦の流れの確かめ：本当の対戦（Showdown）を決着まで打ち、毎ターン・毎回の死に出しの後に、記録係の状態が本当と一致するかを見る。
// 画面と同じ入力の流れにする：
//  - こちらが倒れたら、ターンは「倒れたまま（交代先はまだ）」で記録し、交代先は死に出し（replace）で記録する
//  - 相手が倒れたときも、ターンは「倒れたまま」で記録し、相手が出したポケモンは死に出し（replace）で記録する
//  - 倒れた後の交代先は無作為に選ぶ（番号の若いポケモンとは限らない）。場から下がった相手のポケモンの HP% も入れる
// 見るもの：場のポケモン（両方）、こちらの3匹の HP、相手の見えたポケモンの HP% と倒れたか、死に出しの場面の判定、決着の判定
// 使い方：npx tsx tools/battle/flow-check.ts [試合数=20] [種=1] [交代技を選ぶ割合=0]
//   交代技を選ぶ割合（0〜1）：ボルトチェンジ・とんぼがえり等の、打った後に交代する技を選べるとき、この割合で選ぶ
import { readFileSync } from 'node:fs';
import { loadShowdown, FORMAT } from '../showdown/load.ts';
import { makeRunner } from '../../src/engine/runner.ts';
import { makeAnalyzer } from '../../src/battle/analyze.ts';
import { sideTurnInput, revealFoe, type SideView } from '../../src/learn/viewer.ts';
import { shownPercent } from '../../src/infer/calc.ts';
import type { Action, Position, StatusID } from '../../src/engine/position.ts';

const GAMES = Number(process.argv[2] ?? 20), SEED = Number(process.argv[3] ?? 1), PIVOT = Number(process.argv[4] ?? 0);
const PS = loadShowdown(); const dex = PS.Dex.forFormat(FORMAT); const Runner = makeRunner(PS, FORMAT);
const priors = JSON.parse(readFileSync('data/priors/sets.json', 'utf8'));
const teams = JSON.parse(readFileSync('data/seed/teams_m7.json', 'utf8'));
const selections = JSON.parse(readFileSync('data/seed/selections_m7.json', 'utf8'));
// PARTY=ファイル：こちらのパーティ（data/parties/*.json の形でも、mons の配列でもよい）。REGEN=1：相手の選出に、さいせいりょくのポケモンを入れる
const partyRaw = JSON.parse(readFileSync(process.env.PARTY ?? 'test/fixtures/party-team2-screen.json', 'utf8'));
const party = (partyRaw.mons ?? partyRaw).map((m: any) => ({ ...m, jp: m.jp ?? m.species }));
const Analyzer = makeAnalyzer(PS, FORMAT, priors, teams, selections);
const validator = PS.TeamValidator.get(FORMAT);
const okTeams = teams.filter((t: any) => !validator.validateTeam(t.mons.map((m: any) => ({ ...m, name: '', level: 50, ivs: { hp: 31, atk: 31, def: 31, spa: 31, spd: 31, spe: 31 } }))));
const toID = (s: string) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
let st = SEED * 4099 + 11; const rand = () => { st = (st * 16807) % 2147483647; return st / 2147483647; };
const pick = <T,>(xs: T[]) => xs[Math.floor(rand() * xs.length)];
// 打った後に交代する技（Showdown の selfSwitch）。交代技を選べるとき、PIVOT の割合で選ぶ
const isPivot = (b: any, si: number, a: Action | null) => { if (!a || a.kind !== 'move') return false; const m = dex.moves.get(b.sides[si].active[0].moveSlots[a.slot]?.id); return !!m.selfSwitch; };
let pivots = 0;
// REVIVE=1：相手の構築を、さいきのいのりを持つ型がいるものにし、そのポケモンを選出に入れる。倒れた味方がいれば、さいきのいのりを打つ
const REVIVE = !!process.env.REVIVE;
const isRevive = (b: any, si: number, a: Action | null) => !!a && a.kind === 'move' && b.sides[si].active[0].moveSlots[a.slot]?.id === 'revivalblessing';
let revives = 0;
// SUB=1：みがわりを持つ型を選出に入れ、みがわりを選べるときは半分の割合で打つ
const SUB = !!process.env.SUB;
const isSub = (b: any, si: number, a: Action | null) => !!a && a.kind === 'move' && b.sides[si].active[0].moveSlots[a.slot]?.id === 'substitute';
let subs = 0;
const pickAct = (b: any, si: number, xs: Action[]) => {
  const sb = xs.filter(a => isSub(b, si, a));
  if (SUB && sb.length && !b.sides[si].active[0].volatiles.substitute && rand() < 0.5) return sb[0];
  const rv = xs.filter(a => isRevive(b, si, a));
  if (REVIVE && rv.length && b.sides[si].pokemon.some((p: any) => p.fainted)) return rv[0];
  const pv = xs.filter(a => isPivot(b, si, a)); return pv.length && rand() < PIVOT ? pick(pv) : pick(xs);
};
const pick3 = () => [0, 1, 2, 3, 4, 5].sort(() => rand() - 0.5).slice(0, 3);
const setOf = (m: any) => ({ species: m.species, item: toID(m.item), ability: toID(m.ability), nature: m.nature, evs: m.evs, moves: m.moves.map(toID) });
const base = (sp: string) => dex.species.get(sp).baseSpecies;

const bad: Record<string, number> = {}; const samples: string[] = [];
const note = (kind: string, msg: string) => { if (process.env.ONLY && kind !== process.env.ONLY) return; bad[kind] = (bad[kind] ?? 0) + 1; if (samples.length < (Number(process.env.SAMPLES) || 40)) samples.push(`${kind}：${msg}`); };
let steps = 0, replaces = 0, ends = 0, games = 0, predTurns = 0, predMiss = 0, predNull = 0; const predSamples: string[] = [];
for (let g = 0; g < GAMES; g++) {
  const reviveTeams = okTeams.filter((t: any) => t.mons.some((m: any) => m.moves.map(toID).includes('revivalblessing')));
  const regenTeams = okTeams.filter((t: any) => t.mons.some((m: any) => toID(m.ability) === 'regenerator'));
  const subTeams = okTeams.filter((t: any) => t.mons.some((m: any) => m.moves.map(toID).includes('substitute')));
  const team: any = REVIVE ? pick(reviveTeams) : process.env.REGEN ? pick(regenTeams) : SUB ? pick(subTeams) : pick(okTeams);
  const ourIdx = pick3();
  let oppIdx = pick3();
  if (REVIVE) { const ri = team.mons.findIndex((m: any) => m.moves.map(toID).includes('revivalblessing')); if (!oppIdx.includes(ri)) oppIdx = [oppIdx[0], oppIdx[1], ri]; }
  if (process.env.REGEN) { const ri = team.mons.findIndex((m: any) => toID(m.ability) === 'regenerator'); if (!oppIdx.includes(ri)) oppIdx = [ri, oppIdx[0], oppIdx[1]]; }
  if (SUB) { const ri = team.mons.findIndex((m: any) => m.moves.map(toID).includes('substitute')); if (!oppIdx.includes(ri)) oppIdx = [ri, oppIdx[0], oppIdx[1]]; }
  const ours = ourIdx.map(i => setOf(party[i])), oppSets = oppIdx.map(i => setOf(team.mons[i]));
  const oppSpecies = team.mons.map((m: any) => dex.species.get(m.species).name);
  const pos: Position = { sides: [
    { mons: ours.map(s => ({ set: s, hp: 999, status: '' as StatusID })), active: 0 },
    { mons: oppSets.map(s => ({ set: s, hp: 999, status: '' as StatusID })), active: 0 },
  ] };
  const truth = new Runner(pos, g + 1, true); const b = truth.battle;
  const an = new Analyzer({ ours, ourLead: 0, oppSpecies, ourTeamJa: party.map((m: any) => m.jp) });
  const view: SideView = { side: 0, mySets: ours, foeSpecies: oppSpecies, foeIdx: oppIdx };
  const r0 = revealFoe(dex, b.log, 0, oppSpecies[oppIdx[0]]);
  an.start({ oppLead: oppIdx[0], oppAbility: r0.ability, oppItem: r0.item ?? r0.seen });
  games++;
  const ourHpsTruth = () => ours.map(o => b.sides[0].pokemon.find((p: any) => p.baseSpecies.baseSpecies === base(o.species)).hp);
  const oppIdxOf = (p: any) => oppSpecies.findIndex((n: string) => base(n) === p.baseSpecies.baseSpecies);
  const compare = (where: string) => {
    const us = an.pos.sides[0];
    const ta = b.sides[0].active[0], tIdx = ours.findIndex(o => base(o.species) === ta.baseSpecies.baseSpecies);
    if (us.active !== tIdx) note('こちらの場のポケモン', `${where} 記録係 ${us.active} ／ 本当 ${tIdx}`);
    const th = ourHpsTruth(), ah = us.mons.map(m => m.hp);
    if (JSON.stringify(th) !== JSON.stringify(ah)) note('こちらの HP', `${where} 記録係 ${JSON.stringify(ah)} ／ 本当 ${JSON.stringify(th)}`);
    // 場の状態（画面で「今の状態」を直さない使い方：NOVIS=1 のとき）：まきびし類・壁・おいかぜ、天気・フィールド・トリックルーム、
    // 両方の場のポケモンの能力ランク、こだわりの固定
    if (process.env.NOVIS) {
      const condT = (sd: any) => { const c: string[] = []; for (const k of ['stealthrock', 'spikes', 'toxicspikes', 'stickyweb', 'reflect', 'lightscreen', 'auroraveil', 'tailwind']) if (sd.sideConditions[k]) c.push(k + (sd.sideConditions[k].layers ?? '')); return c.join(','); };
      const condA = (ps: any) => { const c: string[] = []; for (const k of ['stealthrock', 'spikes', 'toxicspikes', 'stickyweb', 'reflect', 'lightscreen', 'auroraveil', 'tailwind']) { const v = ps.cond?.[k]; if (v) c.push(k + (k === 'spikes' || k === 'toxicspikes' ? v : '')); } return c.join(','); };
      for (const si of [0, 1]) if (condT(b.sides[si]) !== condA(an.pos.sides[si])) note('場の状態（まきびし類・壁）', `${where} ${si === 0 ? 'こちら' : '相手'} 記録係 ${condA(an.pos.sides[si])} ／ 本当 ${condT(b.sides[si])}`);
      const fT = `${b.field.weather}|${b.field.terrain}|${b.field.pseudoWeather.trickroom ? 'tr' : ''}`, fA = `${an.pos.field?.weather?.id ?? ''}|${an.pos.field?.terrain?.id ?? ''}|${an.pos.field?.trickroom ? 'tr' : ''}`;
      if (fT !== fA) note('天気・フィールド', `${where} 記録係 ${fA} ／ 本当 ${fT}`);
      const bT = (p: any) => Object.entries(p.boosts).filter(([, v]) => v).map(([k, v]) => `${k}${v}`).sort().join(','), bA = (m: any) => Object.entries(m.boosts ?? {}).filter(([, v]) => v).map(([k, v]) => `${k}${v}`).sort().join(',');
      const ua = an.pos.sides[0].mons[an.pos.sides[0].active], oaM = an.pos.sides[1].mons[an.pos.sides[1].active];
      if (!b.sides[0].active[0].fainted && bT(b.sides[0].active[0]) !== bA(ua)) note('能力ランク（こちら）', `${where} 記録係 ${bA(ua)} ／ 本当 ${bT(b.sides[0].active[0])}`);
      if (!b.sides[1].active[0].fainted && bT(b.sides[1].active[0]) !== bA(oaM)) note('能力ランク（相手）', `${where} 記録係 ${bA(oaM)} ／ 本当 ${bT(b.sides[1].active[0])}`);
      for (const si of [0, 1]) {
        const tp = b.sides[si].active[0], am = an.pos.sides[si].mons[an.pos.sides[si].active];
        const lt = tp.volatiles.choicelock?.move ?? '', la = am.vol?.choicelock ?? '';
        if (!tp.fainted && lt !== la) note('こだわりの固定', `${where} ${si === 0 ? 'こちら' : '相手'} 記録係 ${la} ／ 本当 ${lt}`);
        // みがわりがあるか（残りHPは画面に出ないので、あるかどうかだけ比べる）
        if (!tp.fainted && !!tp.volatiles.substitute !== !!am.vol?.substitute) note('みがわり', `${where} ${si === 0 ? 'こちら' : '相手'} 記録係 ${am.vol?.substitute ?? 'なし'} ／ 本当 ${tp.volatiles.substitute?.hp ?? 'なし'}`);
      }
    }
    // 監査（AUDIT=1）：盤面に残すべき状態を、本当の対戦と広く比べる。画面の「今の状態」を直さない使い方（NOVIS）と合わせて使う
    if (process.env.AUDIT) {
      const PERSIST = ['substitute', 'confusion', 'leechseed', 'taunt', 'encore', 'disable', 'choicelock', 'lockedmove', 'partiallytrapped', 'yawn', 'focusenergy', 'curse', 'stall', 'healblock', 'perishsong', 'flashfire', 'twoturnmove', 'mustrecharge', 'unburden', 'glaiverush'];
      // 1ターンで消える状態（ターンの終わりの時点では残らない、または毎ターン作り直す）は数えない
      const TRANSIENT = new Set(['roost', 'protect', 'flinch', 'mustrecharge', 'endure', 'detect', 'banefulbunker', 'kingsshield', 'spikyshield', 'silktrap', 'burningbulwark', 'obstruct', 'helpinghand', 'magiccoat', 'snatch', 'followme', 'ragepowder', 'destinybond', 'grudge', 'focuspunch', 'beakblast', 'shelltrap', 'quash', 'electrify', 'powder', 'laserfocus', 'dynamax', 'gem', 'stall', 'choicelock', 'lockedmove', 'rage', 'charge', 'attract']);
      for (const si of [0, 1] as const) {
        const tp = b.sides[si].active[0], ps = an.pos.sides[si], am = ps.mons[ps.active];
        const who = si === 0 ? 'こちら' : '相手';
        if (!tp || tp.fainted || !am) continue;
        // 盤面に残している状態の有無
        const map: Record<string, string> = { partiallytrapped: 'bound', twoturnmove: 'twoturn', mustrecharge: 'recharge' };
        for (const k of PERSIST) {
          const t = !!tp.volatiles[k], a = !!(am.vol as any)?.[map[k] ?? k];
          if (t !== a) note(`状態の有無：${k}`, `${where} ${who} 記録係 ${a} ／ 本当 ${t}`);
        }
        // 盤面に残す仕組みがない状態
        for (const k of Object.keys(tp.volatiles)) if (!PERSIST.includes(k) && !TRANSIENT.has(k) && tp.volatiles.twoturnmove?.move !== k) note(`盤面に残せない状態：${k}`, `${where} ${who}`);
        // タイプの変化（へんげんじざい等）と、へんげんじざいを使ったか
        if (tp.types.join('/') !== (am.vol?.types ?? tp.species.types).join('/')) note('タイプの変化', `${where} ${who} 記録係 ${(am.vol?.types ?? tp.species.types).join('/')} ／ 本当 ${tp.types.join('/')}`);
        // リベロの印は abilityState.libero（へんげんじざいは protean）
        const tProtean = !!(tp.abilityState?.protean || tp.abilityState?.libero);
        if (tProtean !== !!am.vol?.proteanUsed) note('へんげんじざいを使ったか', `${where} ${who} 記録係 ${!!am.vol?.proteanUsed} ／ 本当 ${tProtean}`);
        // 姿（メガシンカ・ばけのかわ等）
        const tForme = tp.species.name, aForme = am.forme ?? (am.mega ? '(メガ)' : '');
        const tIsMega = !!tp.species.isMega, tAlt = !tIsMega && tp.species.id !== toID(am.set.species) && tp.species.baseSpecies === dex.species.get(am.set.species).baseSpecies;
        if (tIsMega !== !!am.mega) note('姿：メガシンカ', `${where} ${who} 記録係 ${!!am.mega} ／ 本当 ${tForme}`);
        if (tAlt && am.forme !== tForme) note('姿：メガ以外', `${where} ${who} 記録係 ${aForme} ／ 本当 ${tForme}`);
        // ねむり・もうどくの数え（場のポケモン）
        if (tp.status === 'slp' && am.status === 'slp' && am.statusTime !== tp.statusState.time) note('ねむりの数え', `${where} ${who} 記録係 ${am.statusTime} ／ 本当 ${tp.statusState.time}`);
        if (tp.status === 'tox' && am.status === 'tox' && (am.statusTime ?? 0) !== tp.statusState.stage) note('もうどくの数え', `${where} ${who} 記録係 ${am.statusTime} ／ 本当 ${tp.statusState.stage}`);
        // 壁・おいかぜの残りターン（両方にあるとき）
        for (const k of ['reflect', 'lightscreen', 'auroraveil', 'tailwind']) {
          const t = b.sides[si].sideConditions[k]?.duration, a = (ps.cond as any)?.[k];
          if (t && a && t !== a) note(`残りターン：${k}`, `${where} ${who} 記録係 ${a} ／ 本当 ${t}`);
        }
        // 盤面に残す仕組みがない場の状態（しんぴのまもり等）・その場所の状態（ねがいごと等）
        for (const k of Object.keys(b.sides[si].sideConditions)) if (!['stealthrock', 'spikes', 'toxicspikes', 'stickyweb', 'reflect', 'lightscreen', 'auroraveil', 'tailwind'].includes(k)) note(`盤面に残せない場の状態：${k}`, `${where} ${who}`);
        for (const k of Object.keys(b.sides[si].slotConditions?.[0] ?? {})) if (k !== 'wish' && k !== 'healingwish') note(`盤面に残せない場所の状態：${k}`, `${where} ${who}`);
        if (!!b.sides[si].slotConditions?.[0]?.wish !== !!(ps.cond as any)?.wish) note('ねがいごと', `${where} ${who} 記録係 ${(ps.cond as any)?.wish} ／ 本当 ${b.sides[si].slotConditions?.[0]?.wish?.hp}`);
      }
      // 天気・フィールド・トリックルームの残り（同じものがあるとき）、残す仕組みがないもの
      if (b.field.weather && b.field.weather === an.pos.field?.weather?.id && b.field.weatherState.duration !== an.pos.field!.weather!.turns) note('残りターン：天気', `${where} 記録係 ${an.pos.field!.weather!.turns} ／ 本当 ${b.field.weatherState.duration}`);
      if (b.field.terrain && b.field.terrain === an.pos.field?.terrain?.id && b.field.terrainState.duration !== an.pos.field!.terrain!.turns) note('残りターン：フィールド', `${where} 記録係 ${an.pos.field!.terrain!.turns} ／ 本当 ${b.field.terrainState.duration}`);
      for (const k of Object.keys(b.field.pseudoWeather)) if (k !== 'trickroom') note(`盤面に残せない全体の状態：${k}`, where);
      // こちらの控えも含めた状態異常と持ち物
      ours.forEach((o, k) => {
        const tp = b.sides[0].pokemon.find((p: any) => p.baseSpecies.baseSpecies === base(o.species)), am = an.pos.sides[0].mons[k];
        if (!tp || tp.fainted) return;
        if ((tp.status || '') !== (am.status || '')) note('こちらの状態異常（控えも）', `${where} ${o.species} 記録係 ${am.status} ／ 本当 ${tp.status}`);
        const tItem = tp.item || '', aItem = am.itemGone ? '' : (am.heldItem ?? toID(am.set.item));
        if (tItem !== aItem) note('こちらの持ち物', `${where} ${o.species} 記録係 ${aItem} ／ 本当 ${tItem}`);
      });
      // 相手の見えたポケモンの状態異常と、持ち物がなくなったか
      for (const p of b.sides[1].pokemon) {
        const i = oppIdxOf(p); if (i < 0 || !an.opp[i].seen || p.fainted) continue;
        if ((p.status || '') !== (an.opp[i].status || '')) note('相手の状態異常（見えたポケモン）', `${where} ${oppSpecies[i]} 記録係 ${an.opp[i].status} ／ 本当 ${p.status}`);
        if (!p.item !== !!an.itemGone[i] && (an.itemGone[i] || p.itemKnockedOff || p.lastItem)) note('相手の持ち物がなくなったか', `${where} ${oppSpecies[i]} 記録係 ${!!an.itemGone[i]} ／ 本当 ${!p.item}（最後の持ち物 ${p.lastItem || 'なし'}${p.itemKnockedOff ? '、はたきおとされた' : ''}）`);
      }
    }
    const oa = an.oppOrder[an.pos.sides[1].active], toa = oppIdxOf(b.sides[1].active[0]);
    if (oa !== toa) note('相手の場のポケモン', `${where} 記録係 ${oppSpecies[oa]} ／ 本当 ${oppSpecies[toa]}`);
    for (const p of b.sides[1].pokemon) {
      const i = oppIdxOf(p); if (!an.opp[i].seen) continue;
      const pct = shownPercent(p.hp, p.maxhp);
      if (an.opp[i].hpPct !== pct) note('相手の HP%', `${where} ${oppSpecies[i]} 記録係 ${an.opp[i].hpPct} ／ 本当 ${pct}`);
      if (!!an.opp[i].fainted !== (p.hp <= 0)) note('相手が倒れたか', `${where} ${oppSpecies[i]} 記録係 ${an.opp[i].fainted} ／ 本当 ${p.hp <= 0}`);
    }
  };
  for (let t = 0; t < 80 && !b.ended; t++) {
    const l0 = truth.legalActions(0), l1 = truth.legalActions(1);
    const foeBefore = b.sides[1].active[0];
    const from = b.log.length, turnBefore = b.turn;
    let a0: Action | null = null, a1: Action | null = null;
    for (let tries = 0; tries < 8; tries++) {
      a0 = l0.length ? pickAct(b, 0, l0) : null; a1 = l1.length ? pickAct(b, 1, l1) : null;
      for (const sd of b.sides) if (sd.activeRequest && !sd.activeRequest.wait) sd.choice = { cantUndo: false, error: '', actions: [], forcedSwitchesLeft: 0, forcedPassesLeft: 0, switchIns: new Set(), zMove: false, mega: false, ultra: false, dynamax: false, terastallize: false };
      // 倒れた後の交代は自動で選ばない（maxSteps 0）
      truth.play(a0, a1, 0);
      if (b.turn !== turnBefore || b.ended || b.requestState === 'switch') break;
    }
    if (b.turn === turnBefore && !b.ended && b.requestState !== 'switch') break;
    // とんぼがえり等で、ターンの途中に交代先を選ぶ要求が出ることがある：無作為に選んで、ターンの終わりまで進める
    let guard = 0;
    while (!b.ended && b.requestState === 'switch' && guard++ < 6) {
      const ourNeeds = !!b.sides[0].activeRequest?.forceSwitch, oppNeeds = !!b.sides[1].activeRequest?.forceSwitch;
      const ourFainted = b.sides[0].active[0].fainted;
      // こちらの場のポケモンが倒れた → ターンは倒れたまま記録して、死に出しで交代先を入れる（ここで止める）
      if (ourNeeds && ourFainted) break;
      // 相手の場のポケモンが倒れた（こちらは倒れていない）→ 相手は交代先を出す（画面ではターンの終わりに見える）
      // 相手の場のポケモンが倒れた → 相手が出したポケモンは、こちらと同じく死に出しの画面で入れる（ここで止める）
      if (oppNeeds && b.sides[1].active[0].fainted) break;
      // とんぼがえり等のターンの途中の交代
      if (ourNeeds) b.choose('p1', truth.choiceString(0, pick(truth.legalActions(0))));
      if (oppNeeds) b.choose('p2', truth.choiceString(1, pick(truth.legalActions(1))));
    }
    const lines = (b.log as string[]).slice(from);
    if (isPivot(b, 0, a0) || isPivot(b, 1, a1)) pivots++;
    if (lines.some(l => l.includes('[from] move: Revival Blessing'))) revives++;
    if (lines.some(l => /^\|-start\|p[12]a: [^|]*\|Substitute/.test(l))) subs++;
    const input = sideTurnInput(dex, b, view, lines, a0, a1, foeBefore);
    // 画面で「今の状態」を直さない使い方：見えている状態の本当の値は渡さない。こちらの行動は画面と同じ形（mega の印つき）にする
    if (process.env.NOVIS) { delete input.visible; if (input.ours.kind === 'move') input.ours = { ...input.ours, mega: !!input.ours.mega }; }
    if ((process.env.DUMP ?? "").split(",").includes(`${g}:${t}`)) { console.log(lines.filter(l => process.env.DUMPALL ? !/^\|(t:|split|upkeep|)$/.test(l) && !/^\|(t:|split)\|/.test(l) : /switch|drag|faint|move|damage|-heal|boost|unboost|clearboost|-ability/.test(l)).join('\n')); console.log('入力', JSON.stringify({ ours: input.ours, opp: input.opp, after: input.after })); }
    // 結果の予想（画面が先に入れる値）：こちらの HP が「前のまま」と予想して、本当は変わった欄を数える
    if (process.env.PRED) {
      const before = an.pos.sides[0].mons.map(m => m.hp);
      const pr = an.predict({ ours: input.ours, opp: input.opp }, 24, { ourTo: input.after.ourActive, first: input.first });
      const th = input.after.ourHps!;
      if (!pr) predNull++;
      else { predTurns++; const miss = [0, 1, 2].filter(k => (pr.ourHps[k] === before[k]) !== (th[k] === before[k])); if (miss.length) { predMiss++; if (predSamples.length < 12) predSamples.push(`試合${g} ターン${t} ${JSON.stringify(input.ours)} ${JSON.stringify(input.opp)} 前 ${JSON.stringify(before)} 予想 ${JSON.stringify(pr.ourHps)} 本当 ${JSON.stringify(th)}`); } }
    }
    if ((process.env.DUMP ?? "").split(",").includes(`${g}:${t}`) && process.env.DUMPNAME) console.log((b.log as string[]).filter(l => l.includes(process.env.DUMPNAME!)).slice(-8).join('\n'));
    if ((process.env.DUMP ?? "").split(",").includes(`${g}:${t}`)) console.log('持ち物', JSON.stringify(an.pos.sides.map(sd => sd.mons.map(m => [m.set.species, m.set.item, m.heldItem, m.itemGone]))), JSON.stringify(an.itemChanged), JSON.stringify(an.itemGone));
    if ((process.env.DUMP ?? "").split(",").includes(`${g}:${t}`)) console.log('前の相手', JSON.stringify(an.oppOrder), JSON.stringify(an.pos.sides[1].mons.map(m => [m.set.species, m.hp])), JSON.stringify(an.opp.map((o: any) => [o.seen, o.hpPct, o.fainted])));
    an.record(input);
    if ((process.env.DUMP ?? "").split(",").includes(`${g}:${t}`)) console.log('型', JSON.stringify(an.summary(an.oppOrder[an.pos.sides[1].active])), JSON.stringify(an.pos.sides[1].mons[an.pos.sides[1].active].vol), JSON.stringify(an.pos.sides[1].mons[an.pos.sides[1].active].boosts));
    if ((process.env.DUMP ?? "").split(",").includes(`${g}:${t}`)) console.log('後の相手', JSON.stringify(an.oppOrder), JSON.stringify(an.pos.sides[1].mons.map(m => [m.set.species, m.hp])), JSON.stringify(an.opp.map((o: any) => [o.seen, o.hpPct, o.fainted])), an.notes.slice(-2));
    steps++;
    compare(`試合${g} ターン${t}`);
    if (b.ended) {
      ends++;
      const ourAlive = an.pos.sides[0].mons.filter(m => m.hp > 0).length, oppFainted = an.opp.filter(o => o.fainted).length;
      const endSeen = ourAlive === 0 || oppFainted >= 3;
      if (!endSeen) note('決着の判定', `試合${g} 本当は決着、記録係：こちらの残り ${ourAlive}、相手の倒れた数 ${oppFainted}`);
      if (an.pendingSides().length) note('決着の判定', `試合${g} 決着したのに死に出しの場面と判定 ${an.pendingSides()}`);
      break;
    }
    // 死に出し
    const pend = an.pendingSides();
    const truthPend: number[] = [];
    if (b.requestState === 'switch' && b.sides[0].activeRequest?.forceSwitch) truthPend.push(0);
    if (b.requestState === 'switch' && b.sides[1].activeRequest?.forceSwitch) truthPend.push(1);
    if (JSON.stringify(pend) !== JSON.stringify(truthPend)) note('死に出しの場面の判定', `試合${g} ターン${t} 記録係 ${JSON.stringify(pend)} ／ 本当 ${JSON.stringify(truthPend)}`);
    // 死に出し（出したポケモンがステルスロック等で倒れたら、もう一度）
    for (let k = 0; k < 3 && truthPend.length && !b.ended; k++) {
      const from2 = b.log.length;
      const c0 = truthPend.includes(0) ? pick(truth.legalActions(0)) as any : null, c1 = truthPend.includes(1) ? pick(truth.legalActions(1)) as any : null;
      if (c0) b.choose('p1', truth.choiceString(0, c0));
      if (c1) b.choose('p2', truth.choiceString(1, c1));
      const lines2 = (b.log as string[]).slice(from2);
      const oppTo = c1 ? oppIdxOf(b.sides[1].active[0]) : undefined;
      const rv = oppTo !== undefined ? revealFoe(dex, lines2, 0, oppSpecies[oppTo]) : { ability: undefined, item: undefined };
      // こちらの死に出しで出たポケモンのおみとおしで見えた、相手の場のポケモンの持ち物（2026-12-02）
      const seen = b.sides[1].active[0] ? revealFoe(dex, lines2, 0, b.sides[1].active[0].species.name).seen : undefined;
      an.replace({ ourTo: c0 ? c0.to : undefined, oppTo, ourHps: ourHpsTruth(), oppHpPct: oppTo !== undefined ? shownPercent(b.sides[1].active[0].hp, b.sides[1].active[0].maxhp) : undefined, ...(seen ? { oppItemSeen: seen } : {}), oppAbility: rv.ability, oppItem: rv.item });
      replaces++;
      compare(`試合${g} ターン${t} 死に出しの後`);
      truthPend.length = 0;
      if (!b.ended && b.requestState === 'switch' && b.sides[0].activeRequest?.forceSwitch) truthPend.push(0);
      if (!b.ended && b.requestState === 'switch' && b.sides[1].activeRequest?.forceSwitch) truthPend.push(1);
      if (JSON.stringify(an.pendingSides()) !== JSON.stringify(truthPend)) note('死に出しの場面の判定', `試合${g} ターン${t} 死に出しの後 記録係 ${JSON.stringify(an.pendingSides())} ／ 本当 ${JSON.stringify(truthPend)}`);
    }
  }
}
console.log(`試合 ${games}、ターン ${steps}（交代技を選んだターン ${pivots}、さいきのいのりで復活したターン ${revives}、みがわりを張ったターン ${subs}）、死に出し ${replaces}、決着 ${ends}`);
console.log(Object.keys(bad).length ? `ずれ：${JSON.stringify(bad)}` : 'ずれ：なし');
for (const x of samples) console.log('  ' + x);
if (process.env.PRED) { console.log(`予想：${predTurns}ターン、HP が変わる・変わらないを外したターン ${predMiss}、予想できない ${predNull}`); for (const x of predSamples) console.log('  ' + x); }
