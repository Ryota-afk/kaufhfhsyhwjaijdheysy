// AIどうしの対戦で、片方の側（side：0 は p1、1 は p2）の画面に見えることだけを、対戦の記録係の入力（TurnInput）にする。
// tools/battle/sim-check.ts（p1 だけ）と同じ作り方を、どちらの側からでも作れるようにしたもの。
// 「今の状態」の欄は、利用者が画面どおりに直した前提で、見えるもの（能力ランク・天気・まきびし等）は本当の値を渡す。
import type { TurnInput } from '../battle/analyze.ts';
import type { Action, StatusID } from '../engine/position.ts';
import { shownPercent } from '../infer/calc.ts';

/** 記録の行で、HP の欄がどこにあるか（|switch|主語|姿|HP、|-damage|主語|HP、|-heal|主語|HP）。 */
const kindHpField = (kind: string) => kind === 'switch' || kind === 'drag' || kind === 'replace' ? 4 : 3;

export interface SideView {
  side: 0 | 1;
  mySets: { species: string }[];        // 自分の3匹（盤面の並び）
  foeSpecies: string[];                 // 相手の6匹（構築の並び）
  foeIdx: number[];                     // 相手の盤面の並び → 構築の番号
}

/**
 * ターンの記録の行 lines から、相手の場のポケモンの持ち物・特性の表示を拾う。Showdown の記録の読み方：
 *  - 「|-ability|ポケモン|特性」：そのポケモンの特性。「[from] ability: X」がついていれば、そのポケモンの本当の特性は X（トレース等。表示の特性は写したもの）
 *  - それ以外の行の「[from] ability: X|[of] ポケモン」：[of] のポケモンの特性が X（さめはだ等）。[of] がなければ行の最初のポケモン
 *  - 「|-item|ポケモン|持ち物」「|-enditem|ポケモン|持ち物」、「[from] item: X」：持ち物は行の最初のポケモン（[of] があればそのポケモン）のもの
 */
/** 相手の場のポケモンの、画面に見える姿（イリュージョンで化けていれば化けた姿） */
export const shownFoe = (b: any, side: 0 | 1) => { const fa = b.sides[1 - side].active[0]; return fa?.illusion ?? fa; };
/** このターンにイリュージョンが解けた相手のポケモンの種族名（|replace|）。なければ null */
export function illusionBroken(lines: string[], side: 0 | 1): string | null {
  const them = side === 0 ? 'p2' : 'p1';
  const l = lines.find(x => x.startsWith(`|replace|${them}a: `));
  return l ? l.split('|')[3].split(',')[0] : null;
}
/** ターンの前の、相手の場のポケモンの様子（イリュージョンの扱いに使う） */
export interface FoeBefore { mon: any; disguised: boolean; shownName: string | undefined }
export const foeBeforeOf = (b: any, side: 0 | 1): FoeBefore => { const fa = b.sides[1 - side].active[0]; return { mon: fa, disguised: !!fa?.illusion, shownName: (fa?.illusion ?? fa)?.name }; };
/**
 * イリュージョンが解けたターンの扱い（画面で見て入れる利用者と同じ）：
 * - remapTo：前のターンから化けて場にいた（記録を書き換えて当て直す）なら、ゾロアークの6匹の番号。そうでなければ -1
 * - lines：解ける前の行の化けた名前を、本当の名前に読み替えた記録
 * |replace| が出たとき、または化けたまま倒れたときに、解けたとする。
 */
export function illusionTurn(dex: any, lines: string[], side: 0 | 1, before: FoeBefore, foeSpecies: string[]): { remapTo: number; lines: string[] } {
  const broke = illusionBroken(lines, side) ?? (before.disguised && before.mon?.fainted ? before.mon.species.name : null);
  if (!broke) return { remapTo: -1, lines };
  const base = dex.species.get(broke).baseSpecies;
  const z = foeSpecies.findIndex(n => dex.species.get(n).baseSpecies === base);
  const remapTo = z >= 0 && before.mon && dex.species.get(before.mon.species.name).baseSpecies === base ? z : -1;
  const them = side === 0 ? 'p2' : 'p1';
  const ri = lines.findIndex(l => l.startsWith(`|replace|${them}a: `));
  const fi = lines.findIndex(l => l.startsWith(`|faint|${them}a: `));
  const r = ri >= 0 ? ri : fi + 1;
  const trueName = ri >= 0 ? lines[ri].split('|')[2].slice(5) : before.mon?.name;
  const swl = lines.slice(0, r).reverse().find(l => l.startsWith(`|switch|${them}a: `) || l.startsWith(`|drag|${them}a: `));
  const disguise = swl ? swl.split('|')[2].slice(5) : before.shownName;
  if (!disguise || !trueName || disguise === trueName || r <= 0) return { remapTo, lines };
  const re = new RegExp(`\\|${them}a: ${disguise.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=\\||$)`, 'g');
  return { remapTo, lines: lines.map((l, k) => k < r ? l.replace(re, `|${them}a: ${trueName}`) : l) };
}
export function revealFoe(dex: any, lines: string[], side: 0 | 1, foeActiveSpecies: string) {
  const foe = side === 0 ? 'p2' : 'p1';
  const isFoe = (who: string | undefined) => !!who && who.startsWith(`${foe}a: `) && dex.species.get(who.slice(5)).baseSpecies === dex.species.get(foeActiveSpecies).baseSpecies;
  let item: string | undefined, ability: string | undefined, seen: string | undefined;
  for (const l of lines) {
    const f = l.split('|');
    const kind = f[1], subject = f[2];
    const of = /\[of\] (p[12]a: [^|]*)/.exec(l)?.[1];
    const fromAb = /\[from\] ability: ([^|]*)/.exec(l)?.[1];
    const fromItem = /\[from\] item: ([^|]*)/.exec(l)?.[1];
    if (kind === '-ability') {
      if (isFoe(subject)) ability = fromAb ?? f[3];
    } else if (kind === '-start' && f[3]?.startsWith('ability: ')) {
      // 「|-start|ポケモン|ability: Flash Fire」（もらいびが発動した等）：そのポケモンの特性
      if (isFoe(subject)) ability = f[3].slice(9);
    } else if (fromAb) {
      if (isFoe(of ?? subject)) ability = fromAb;
    }
    // トリック・すりかえ・どろぼう等で「手に入れた」持ち物は、そのポケモンの元の持ち物ではないので拾わない
    const gotByMove = /\[from\] move: (Trick|Switcheroo|Thief|Covet|Bestow)/.test(l);
    // こちらのおみとおしで見えただけの持ち物は「発動」ではない（画面の入力は持ち物の発動の欄なので、利用者も入れない）。
    // 前は発動として入れ、食べる持ち物（オボンのみ等）を使い切ったことにして、本当の型が消えた（2026-12-02 M-D の確かめ 種5）
    // 見えただけの持ち物として返す（画面の「見えただけの相手の持ち物」の欄。2026-12-02）
    const frisked = kind === '-item' && fromAb === 'Frisk';
    if (frisked && isFoe(subject)) seen = f[3];
    if ((kind === '-item' || kind === '-enditem') && !frisked) {
      if (isFoe(subject) && !fromItem && !gotByMove) item = f[3];
    }
    if (fromItem && isFoe(of ?? subject)) item = fromItem;
  }
  return { item, ability, seen };
}

/**
 * 1ターン分の入力を作る。b は本当の対戦（Showdown）、lines はそのターンの記録の行、mine / foe は両者が選んだ行動（盤面の並び）、
 * foeActiveBefore はターンの始めの相手の場のポケモン。
 */
export function sideTurnInput(dex: any, b: any, v: SideView, lines: string[], mine: Action | null, foe: Action | null, foeActiveBefore: any): TurnInput {
  const s = v.side, me = s === 0 ? 'p1' : 'p2', them = s === 0 ? 'p2' : 'p1';
  const mySide = b.sides[s], foeSide = b.sides[1 - s];
  const own = (l: string) => !l.includes('[from]') || l.includes('[from] lockedmove');
  const moveLines = lines.filter(l => /^\|move\|p[12]a:/.test(l) && own(l));
  // 相手の場のポケモンが出した技（イリュージョンで化けていると、記録の行には化けた名前で出るので、名前では探さない。
  // 1ターンに技を出せるのは場の1匹だけで、交代で出てきたポケモンは技を出さない）
  void foeActiveBefore;
  const foeMoveLine = lines.find(l => l.startsWith(`|move|${them}a: `) && own(l));
  const sw = foe?.kind === 'switch' ? v.foeIdx[foe.to] : -1;
  const opp: TurnInput['opp'] = sw >= 0 ? { kind: 'switch', to: sw }
    : foeMoveLine ? { kind: 'move', move: foeMoveLine.split('|')[3], mega: lines.some(l => l.startsWith(`|-mega|${them}a`)) } : { kind: 'none' };
  const iMoved = lines.some(l => l.startsWith(`|move|${me}a`) && own(l));
  const ours: TurnInput['ours'] = !mine ? { kind: 'none' } : mine.kind === 'switch' ? mine : iMoved ? mine : { kind: 'none' };
  const bothMoved = ours.kind === 'move' && opp.kind === 'move';
  const fa = foeSide.active[0], ma = mySide.active[0];
  // 画面に見える姿（イリュージョンで化けていれば化けた姿）。利用者は化けた姿しか分からないので、それで入れる（HP は本当の HP）
  const fd = fa.illusion ?? fa;
  const oppActive = v.foeSpecies.findIndex(n => dex.species.get(n).baseSpecies === fd.baseSpecies.baseSpecies);
  const rv = revealFoe(dex, lines, s, fd.species.name);
  // 化けた姿で交代して出てきたときは、交代先も化けた姿
  if (opp.kind === 'switch' && fa.illusion && dex.species.get(v.foeSpecies[opp.to] ?? '').baseSpecies === fa.baseSpecies.baseSpecies && oppActive >= 0) opp.to = oppActive;
  const ourActive = v.mySets.findIndex(o => dex.species.get(o.species).baseSpecies === ma.baseSpecies.baseSpecies);
  const ourHps = v.mySets.map(o => mySide.pokemon.find((p: any) => p.baseSpecies.baseSpecies === dex.species.get(o.species).baseSpecies).hp);
  const input: TurnInput = {
    ours, opp,
    first: bothMoved && moveLines.length >= 2 ? (moveLines[0].startsWith(`|move|${them}a`) ? 'them' : 'us') : undefined,
    critOnOpp: lines.some(l => l.startsWith(`|-crit|${them}a`)), critOnUs: lines.some(l => l.startsWith(`|-crit|${me}a`)),
    oppItem: rv.item, oppAbility: rv.ability, ...(rv.seen ? { oppItemSeen: rv.seen } : {}),
    ourMega: lines.some(l => l.startsWith(`|-mega|${me}a`)), oppMega: lines.some(l => l.startsWith(`|-mega|${them}a`)),
    after: { ourActive, ourHp: ma.hp, ourStatus: (ma.status || '') as StatusID, oppActive, oppHpPct: shownPercent(fa.hp, fa.maxhp), oppStatus: (fa.status || '') as StatusID, ourHps },
  };
  // そのターンに場にいた相手のポケモンのうち、ターンの後の場のポケモン以外（交代・とんぼがえり・ドラゴンテール・にげごし・倒れた等）の HP%：画面で見えていた値
  const onField = new Set<any>([foeActiveBefore]);
  for (const l of lines) { const m = new RegExp(`^\\|(?:switch|drag|replace)\\|${them}a: `).exec(l); if (m) { const p = foeSide.active[0] && foeSide.pokemon.find((q: any) => l.includes(`|${q.species.name},`) || l.includes(`|${q.baseSpecies.name},`) || l.split('|')[3]?.startsWith(q.species.name)); if (p) onField.add(p); } }
  // 画面で見えるのは、下がる前の HP%（さいせいりょくの回復は画面に出ない）。対戦の記録で、そのポケモンの最後に見えた HP% を使う
  const lastShown = (p: any) => {
    const log: string[] = b.log; let pct: number | null = null;
    for (const l of log) {
      const f = l.split('|');
      // さいせいりょくの回復（下がるときに起きる）は、画面に見えないので使わない
      if (!f[2]?.startsWith(`${them}a: `) || f[2].slice(5) !== p.name || l.includes('[from] ability: Regenerator')) continue;
      // 「50/100」の後ろに状態異常（ brn）や印（g）が付くことがある
      const m = /^(\d+)\/100(?!\d)/.exec(f[kindHpField(f[1])] ?? '');
      if (m) pct = Number(m[1]);
      else if (/^0 fnt/.test(f[kindHpField(f[1])] ?? '')) pct = 0;
    }
    return pct;
  };
  const others: Record<number, number> = {};
  for (const p of onField) {
    if (!p || p === fa) continue;
    const bi = v.foeSpecies.findIndex(n => dex.species.get(n).baseSpecies === p.baseSpecies.baseSpecies);
    if (bi >= 0 && bi !== oppActive) others[bi] = p.hp <= 0 ? 0 : (lastShown(p) ?? shownPercent(p.hp, p.maxhp));
  }
  if (Object.keys(others).length) input.after.oppHps = others;
  // 相手の交代技の交代先（|switch|…|[from] U-turn 等）が、ターンの終わりの場のポケモンと違う（同じターンにドラゴンテール等で入れ替わった）
  for (const l of lines) {
    const m = new RegExp(`^\\|switch\\|${them}a: [^|]*\\|([^,|]*)[^|]*\\|[^|]*\\|\\[from\\] (.*)$`).exec(l);
    if (!m || !dex.moves.get(m[2]).selfSwitch) continue;
    const bi = v.foeSpecies.findIndex(n => dex.species.get(n).baseSpecies === dex.species.get(m[1]).baseSpecies);
    if (bi >= 0 && bi !== oppActive) input.oppPivotTo = bi;
  }
  // 場から下がった相手のポケモンの持ち物の表示（ドラゴンテールで出される前に食べたきのみ等）
  const otherItems: Record<number, string> = {};
  for (const p of onField) {
    if (!p || p === fa) continue;
    const bi = v.foeSpecies.findIndex(n => dex.species.get(n).baseSpecies === p.baseSpecies.baseSpecies);
    const it = revealFoe(dex, lines, s, p.species.name).item;
    if (bi >= 0 && bi !== oppActive && it) otherItems[bi] = it;
  }
  if (Object.keys(otherItems).length) input.oppItems = otherItems;
  // 追加効果で下がった能力（画面に「○○が下がった」と出る）：確率で起きる追加効果の能力ダウンだけ（技そのものの効果は除く）
  const drops: [string[], string[]] = [[], []];
  let lastMv: any = null;
  for (const l of lines) {
    if (l.startsWith('|move|')) { lastMv = dex.moves.get(l.split('|')[3]); continue; }
    if (!lastMv || !l.startsWith('|-unboost|')) continue;
    const chance = [lastMv.secondary, ...(lastMv.secondaries ?? [])].some((sec: any) => sec && (sec.chance ?? 100) < 100 && sec.boosts);
    if (!chance || lastMv.boosts || lastMv.self?.boosts) continue;
    const f = l.split('|'); const who = f[2].startsWith(me) ? 0 : 1;
    drops[who].push(f[3]);
  }
  if (drops[0].length || drops[1].length) input.drops = drops;
  // みがわりが壊れた（画面に出る）
  const broken: [boolean, boolean] = [lines.some(l => l.startsWith(`|-end|${me}a: `) && l.includes('|Substitute')), lines.some(l => l.startsWith(`|-end|${them}a: `) && l.includes('|Substitute'))];
  if (broken[0] || broken[1]) input.subBroken = broken;
  // しめつけが解けた（画面に出る。Showdown の記録：|-end|ポケモン|技|[partiallytrapped]。交代で消えたとき（[silent]）は除く）
  const unbound: [boolean, boolean] = [me, them].map(w => lines.some(l => l.startsWith(`|-end|${w}a: `) && l.includes('[partiallytrapped]') && !l.includes('[silent]'))) as [boolean, boolean];
  if (unbound[0] || unbound[1]) input.boundEnded = unbound;
  // こんらんした（画面に出る。|-start|ポケモン|confusion、つかれはててのときは [fatigue] 付き）
  const confused: [boolean, boolean] = [me, them].map(w => lines.some(l => l.startsWith(`|-start|${w}a: `) && l.includes('|confusion'))) as [boolean, boolean];
  if (confused[0] || confused[1]) input.confused = confused;
  // かなしばりにされた（画面に出る。|-start|ポケモン|Disable|技）
  const disabled: [boolean, boolean] = [me, them].map(w => lines.some(l => l.startsWith(`|-start|${w}a: `) && l.includes('|Disable|'))) as [boolean, boolean];
  if (disabled[0] || disabled[1]) input.disabled = disabled;
  // 技が外れたか（画面に「当たらなかった」と出る）。技を出した側だけに入れる
  if (ours.kind === 'move') input.ourMissed = lines.some(l => l.startsWith(`|-miss|${me}a`));
  if (opp.kind === 'move') input.oppMissed = lines.some(l => l.startsWith(`|-miss|${them}a`));
  // さいきのいのりで復活したポケモン（Showdown の記録：|-heal|p2: 名前|HP|[from] move: Revival Blessing）
  for (const l of lines) {
    const m = /^\|-heal\|(p[12])[a-z]?: ([^|]*)\|[^|]*\|\[from\] move: Revival Blessing/.exec(l);
    if (!m) continue;
    const sideMons = (m[1] === me ? mySide : foeSide).pokemon;
    const p = sideMons.find((q: any) => q.name === m[2] || q.species.name === m[2]);
    if (!p) continue;
    if (m[1] === them) { const bi = v.foeSpecies.findIndex(n => dex.species.get(n).baseSpecies === p.baseSpecies.baseSpecies); if (bi >= 0) input.oppRevived = bi; }
    else { const k = v.mySets.findIndex(o => dex.species.get(o.species).baseSpecies === p.baseSpecies.baseSpecies); if (k >= 0) input.ourRevived = k; }
  }
  const boostsOf = (p: any): Record<string, number> => Object.fromEntries(Object.entries(p.boosts as Record<string, number>).filter(([, x]) => x));
  const condOf = (side: any) => { const c: any = {}; for (const k of ['stealthrock', 'spikes', 'toxicspikes', 'stickyweb', 'reflect', 'lightscreen', 'auroraveil', 'tailwind']) if (side.sideConditions[k]) c[k] = side.sideConditions[k].layers ?? 1; return c; };
  const volOf = (p: any) => ({ leechseed: !!p.volatiles.leechseed, substitute: !!p.volatiles.substitute });
  input.visible = { ourItem: ma.item, vol: [volOf(ma), volOf(fa)], boosts: [boostsOf(ma), boostsOf(fa)], weather: b.field.weather, terrain: b.field.terrain, trickroom: !!b.field.pseudoWeather.trickroom, cond: [condOf(mySide), condOf(foeSide)] };
  return input;
}
