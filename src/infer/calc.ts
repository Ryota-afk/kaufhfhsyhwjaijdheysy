// Showdown を使って、候補ごとの「行動の順番」と「ダメージ（乱数16通り）」を計算し、手がかり（Clue）を作る。
// PS（Showdown 本体）は外から渡す（Node では vendor、ブラウザでは組み立てたファイル）。
import { makeRunner } from '../engine/runner.ts';
import { makeCloner } from '../engine/clone.ts';
import type { Position, MonSet } from '../engine/position.ts';
import type { Clue, SetCand } from './sets.ts';

const toID = (s: string) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

/** チャンピオンズで相手に見えるHPの割合（Showdown の getHealth と同じ：切り捨て、残っていれば最低1）。 */
export function shownPercent(hp: number, maxhp: number): number {
  if (hp <= 0) return 0;
  return Math.floor(100 * hp / maxhp) || 1;
}

/**
 * ダメージの後、ターンの終わりまでの HP の増減（分かっているものだけ）。Showdown の順と式：
 * オボンのみ（HP 半分以下になった直後。最大HP/4）→ ターンの終わり：すなあらし（最大HP/16）→ グラスフィールド（地面にいれば回復 最大HP/16）
 * → たべのこし（回復 最大HP/16）→ どく（最大HP/8）・もうどく（最大HP/16×段階）→ やけど（最大HP/16）。端数は切り捨て、最小1。
 */
export interface Residual {
  sitrus?: boolean;       // オボンのみを持っていて、まだ食べていない
  end: boolean;           // ターンの終わりの処理があった（決着していない）
  sand?: boolean;         // すなあらしのダメージを受ける
  grassy?: boolean;       // グラスフィールドで回復する
  leftovers?: boolean;    // たべのこしで回復する
  status?: '' | 'psn' | 'tox' | 'brn';  // ターンの終わりにダメージを受ける状態異常（マジックガード等で受けないなら ''）
  toxStage?: number;      // もうどくの、このターンの前の段階（0から）
}
/** ダメージの直後のオボンのみ（HP 半分以下で最大HP/4）。食べたら r.sitrus を消した Residual を返す（回復の技より前に食べるため） */
export function eatSitrusNow(x: number, max: number, r: Residual | undefined): [number, Residual | undefined] {
  if (!r?.sitrus || x <= 0 || x > max / 2) return [x, r];
  return [Math.min(max, x + Math.max(1, Math.floor(max / 4))), { ...r, sitrus: false }];
}
export function applyResidual(x: number, max: number, r: Residual | undefined): number {
  if (!r || x <= 0) return Math.max(0, x);
  let sitrus = !!r.sitrus;
  const eat = () => { if (sitrus && x > 0 && x <= max / 2) { x = Math.min(max, x + Math.max(1, Math.floor(max / 4))); sitrus = false; } };
  const dmg = (d: number) => { x = Math.max(0, x - Math.max(1, Math.floor(d))); eat(); };
  const heal = (h: number) => { if (x > 0 && x < max) x = Math.min(max, x + Math.max(1, Math.floor(h))); };
  eat();
  if (!r.end) return x;
  if (r.sand) dmg(max / 16);
  if (x <= 0) return 0;
  if (r.grassy) heal(max / 16);
  if (r.leftovers) heal(max / 16);
  if (r.status === 'psn') dmg(max / 8);
  else if (r.status === 'tox') { const st = Math.min(15, (r.toxStage ?? 0) + 1); x = Math.max(0, x - Math.max(1, Math.floor(max / 16)) * st); eat(); }
  if (x > 0 && r.status === 'brn') dmg(max / 16);
  return x;
}

export function makeCalc(PS: any, FORMAT: string) {
  const Runner = makeRunner(PS, FORMAT);
  const dex = PS.Dex.forFormat(FORMAT);
  const clone = makeCloner(dex, PS.Pokemon);

  /** 盤面 pos の、相手側 oppSide の場の1匹を候補 c に置き換えた盤面。 */
  function withCandidate(pos: Position, oppSide: 0 | 1, species: string, c: { item: string; ability: string; nature: string; evs: any; moves: string[] }): Position {
    const p: Position = JSON.parse(JSON.stringify(pos));
    const s = p.sides[oppSide];
    const m = s.mons[s.active];
    const set: MonSet = { species, item: toID(c.item), ability: toID(c.ability), nature: c.nature, evs: c.evs, moves: c.moves.length ? c.moves.map(toID) : ['splash'] };
    // 盤面の HP は、盤面を作ったときの型（m.set）の実数。候補の最大HPに対する同じ割合に直す（相手の HP は画面の % しか分からない）。
    // 前は実数のまま（最大HPを超える分だけ切っていた）で、HP の少ない型で作った盤面だと、候補の HP の割合が低くなり、
    // げきりゅう等（HP 1/3 以下で強くなる）が本当は働かないのに働いていた（2026-12-01 種45、アシレーヌのアクアジェット）
    const maxhp = dex.species.get(species).baseStats.hp + c.evs.hp + 75;
    const oldMax = dex.species.get(m.set.species).baseStats.hp + (m.set.evs?.hp ?? 0) + 75;
    const hp = m.hp <= 0 ? 0 : Math.max(1, Math.min(maxhp, Math.round(m.hp * maxhp / oldMax)));
    s.mons[s.active] = { ...m, set, hp };
    return p;
  }

  /**
   * 技を使ったときのダメージを、乱数16通り（85%〜100%）について返す。crit が true なら急所。
   * Showdown の useMoveInner と同じく、タイプ・技の変化（スキン系の特性など）を当ててから getDamage を呼ぶ。
   * 連続技は1発分。失敗・無効なら null。
   */
  // 受ける側がこのターンにまだ動くか（Showdown の queue.willMove）で威力が変わるもの。アナライズ（動かないなら1.3倍）、
  // しっぺがえし（先に動かれていたら2倍）、でんげきくちばし・エラがみ（まだ動いていなければ2倍）（2026-12-02 M-D の確かめで見つけた。
  // 前は空の対戦で1発打っていたので、いつも「受ける側はもう動かない」扱いだった）
  const ORDER_BP_MOVES = ['payback', 'boltbeak', 'fishiousrend'];
  /** targetLater：受ける側がこの後に動くか（true／false）。null は分からない：威力が順で変わるときは、両方の場合を半分ずつ混ぜる */
  function damageRolls(pos: Position, attackerSide: 0 | 1, moveId: string, crit: boolean, targetLater: boolean | null = false): number[] | null {
    const b0 = new Runner(pos, 1).battle;
    // ターンの初めの処理（例：ねつこうかんでやけどが治る）を通して、技を出すときの状態にそろえる
    b0.eachEvent('Update');
    const src0 = b0.sides[attackerSide].active[0];
    const sensitive = !!src0 && (src0.hasAbility('analytic') || ORDER_BP_MOVES.includes(toID(moveId)));
    if (!sensitive) return damageRollsOn(b0, attackerSide, moveId, crit, false);
    if (targetLater !== null) return damageRollsOn(b0, attackerSide, moveId, crit, targetLater);
    const a = damageRollsOn(b0, attackerSide, moveId, crit, false), b = damageRollsOn(b0, attackerSide, moveId, crit, true);
    return a && b ? [...a, ...b] : a ?? b;
  }
  function damageRollsOn(b0: any, attackerSide: 0 | 1, moveId: string, crit: boolean, targetLater: boolean): number[] | null {
    const out: number[] = [];
    for (let roll = 0; roll < 16; roll++) {
      // きのみを食べるなどの変化が次の乱数の計算に残らないよう、乱数ごとに盤面を複製する
      const b = clone(b0);
      const src = b.sides[attackerSide].active[0], tgt = b.sides[1 - attackerSide].active[0];
      // 受ける側がこの後に動く：その行動を予定に入れておく（willMove が見るのは choice と pokemon だけ）
      if (targetLater && tgt) b.queue.list.push({ choice: 'move', pokemon: tgt, order: 200, priority: 0, speed: 0, sub: 0, moveid: '' });
      let move = dex.getActiveMove(toID(moveId));
      b.setActiveMove(move, src, tgt);
      b.singleEvent('ModifyType', move, null, src, tgt, move, move);
      b.singleEvent('ModifyMove', move, null, src, tgt, move, move);
      move = b.runEvent('ModifyType', src, tgt, move, move);
      move = b.runEvent('ModifyMove', src, tgt, move, move);
      // 技を出す前の処理（例：エレクトロビームの「とくこう」アップ）と、当たる直前の処理（例：へんげんじざいのタイプ変化）
      if (!b.singleEvent('TryMove', move, null, src, tgt, move) || !b.runEvent('TryMove', src, tgt, move)) return null;
      if (!b.singleEvent('PrepareHit', move, {}, tgt, src, move) || !b.runEvent('PrepareHit', src, tgt, move)) return null;
      move.willCrit = crit;
      const tr = b.trunc;
      b.randomizer = (d: number) => tr(tr(d * (100 - roll)) / 100);
      const d = b.actions.getDamage(src, tgt, move, true);
      if (typeof d !== 'number') return null;
      out.push(d);
    }
    return out;
  }

  /** 両者が技を選んだときに、相手が先に動く確率（同じ素早さは1/2。せんせいのツメは1/5で先に動く）。 */
  function oppFirstProb(pos: Position, ourSide: 0 | 1, ourMove: string, oppMove: string): number {
    const r = new Runner(pos, 1);
    const b = r.battle;
    const us = b.sides[ourSide].active[0], them = b.sides[1 - ourSide].active[0];
    const act = (pokemon: any, id: string) => {
      const a: any = { choice: 'move', pokemon, move: dex.getActiveMove(toID(id)), targetLoc: 1, order: 200, fractionalPriority: 0 };
      b.getActionSpeed(a);
      return a;
    };
    const a = act(us, ourMove), o = act(them, oppMove);
    let p: number;
    if (o.priority !== a.priority) p = o.priority > a.priority ? 1 : 0;
    else if (o.speed !== a.speed) p = o.speed > a.speed ? 1 : 0;
    else p = 0.5;
    if (them.hasItem('quickclaw') && o.priority === a.priority) p = 0.2 + 0.8 * p;
    if (us.hasItem('quickclaw') && o.priority === a.priority) p = 0.8 * p;
    return p;
  }

  /**
   * 手がかり：素早さの順番。こちらの技 ourMove と相手の技 oppMove で、相手が先に動いた（oppFirst）か。
   * pos はそのターンの初めの盤面（相手の場の1匹は候補で置き換える）。
   */
  // 計算の使い回しの鍵：結果を決める能力（stat）の能力ポイントと、性格の上がり下がりだけで比べる（ほかの能力ポイントだけ違う候補は同じ結果）。
  // 候補が多い（Smogon の配分を多く取り込んだ）ときの記録の時間を抑えるため（2026-12-02）
  const natEff = (nature: string, stat: string) => { const n = dex.natures.get(nature); return n.plus === stat ? 1 : n.minus === stat ? -1 : 0; };
  // 能力の使い方が変わる技（自分の防御・相手の攻撃・速さ等で決まる）は、鍵を細かくしない
  const ODD_STAT_MOVES = new Set(['bodypress', 'foulplay', 'photongeyser', 'shellsidearm', 'terablast', 'gyroball', 'electroball', 'beatup', 'heavyslam', 'heatcrash']);
  const attackStat = (mv: any): string | null => ODD_STAT_MOVES.has(mv.id) ? null : mv.category === 'Physical' ? 'atk' : mv.category === 'Special' ? 'spa' : null;
  const defenseStat = (mv: any): string | null => ODD_STAT_MOVES.has(mv.id) ? null : ['psyshock', 'psystrike', 'secretsword'].includes(mv.id) || mv.category === 'Physical' ? 'def' : mv.category === 'Special' ? 'spd' : null;
  const HP_SENSITIVE_AB = new Set(['blaze', 'torrent', 'overgrow', 'swarm', 'defeatist']);
  const HP_POWER_MOVES = new Set(['eruption', 'waterspout', 'dragonenergy', 'flail', 'reversal', 'hardpress']);
  function clueOrder(pos: Position, ourSide: 0 | 1, species: string, ourMove: string, oppMove: string, oppFirst: boolean): Clue {
    const cache = new Map<string, number>();
    return {
      label: `${oppFirst ? '相手が先' : 'こちらが先'}（${ourMove} と ${oppMove}）`,
      like: (c: SetCand) => {
        const key = JSON.stringify([c.item, c.ability, natEff(c.nature, 'spe'), c.evs.spe]);
        let p = cache.get(key);
        if (p === undefined) {
          try { p = oppFirstProb(withCandidate(pos, (1 - ourSide) as 0 | 1, species, { ...c, moves: [oppMove] }), ourSide, ourMove, oppMove); } catch (e: any) { if ((globalThis as any).process?.env?.DEBUG_CALC) console.log("順番の計算の失敗", species, c.item, e.message); p = oppFirst ? 0 : 1; }
          cache.set(key, p);
        }
        return oppFirst ? p : 1 - p;
      },
    };
  }

  /**
   * 技が急所になる確率（第9世代：急所ランク0 → 1/24、1 → 1/8、2 → 1/2、3以上 → 1）。
   * ランク：技の急所ランク＋ピントレンズ・するどいツメ（+1）＋きょううん（+1）＋きあいだめ（+2）。必ず急所の技は1。
   */
  function critChance(pos: Position, side: 0 | 1, moveId: string): number {
    const m = pos.sides[side].mons[pos.sides[side].active];
    const mv = dex.moves.get(moveId);
    if (mv.willCrit) return 1;
    let stage = (mv.critRatio ?? 1) - 1;
    const item = m.itemGone ? '' : toID(m.heldItem ?? m.set.item);
    if (item === 'scopelens' || item === 'razorclaw') stage++;
    if (toID(m.set.ability) === 'superluck') stage++;
    if (m.vol?.focusenergy) stage += 2;
    return [1 / 24, 1 / 8, 1 / 2][stage] ?? 1;
  }

  /**
   * 手がかり：こちらの技で、相手の見えるHPが before% から after% になった。crit は急所の表示があったか。
   * crit が undefined（入れていない）なら、急所かどうかは分からないとして、急所の確率で両方を混ぜる
   * （相手がシェルアーマー・カブトアーマーなら急所にならない）。
   * 相手の本当のHPは分からないので、before% に当たるHPの値を等しくありうるとして数える。
   */
  // heal：ダメージの後に、HPを受けた側が自分で回復する技（じこさいせい等。最大HP×heal[0]/heal[1]を四捨五入。Showdown の battle-actions と同じ）を出したとき
  // resFor：候補ごとの、ダメージ（と回復の技）の後、ターンの終わりまでの相手の HP の増減
  // targetLater：相手がこの後に動くか（こちらが先に動いた等。null は分からない）
  function clueDamageToOpp(pos: Position, ourSide: 0 | 1, species: string, ourMove: string, before: number, after: number, crit: boolean | undefined, heal?: [number, number], resFor?: (c: SetCand) => Residual, targetLater: boolean | null = null): Clue {
    const cache = new Map<string, number>();
    const oppSide = (1 - ourSide) as 0 | 1;
    const pc = crit === undefined ? critChance(pos, ourSide, ourMove) : 0;
    return {
      label: `${ourMove} で相手のHPが ${before}% → ${after}%${heal ? '（相手の回復の後）' : ''}${resFor ? '（ターンの終わりの増減の後）' : ''}${crit ? '（急所）' : crit === undefined ? '（急所は不明）' : ''}`,
      like: (c: SetCand) => {
        const ds = defenseStat(dex.moves.get(ourMove));
        const key = ds ? JSON.stringify([c.item, c.ability, c.evs.hp, natEff(c.nature, ds), (c.evs as any)[ds]]) : JSON.stringify([c.item, c.ability, c.nature, c.evs]);
        let p = cache.get(key);
        if (p !== undefined) return p;
        const maxhp = dex.species.get(species).baseStats.hp + c.evs.hp + 75;
        const oppMon = pos.sides[oppSide].mons[pos.sides[oppSide].active];
        const endure = (h: number) => h === maxhp && (toID(c.ability) === 'sturdy' || (toID(c.item) === 'focussash' && !oppMon.itemGone));
        const hs: number[] = [];
        for (let h = 1; h <= maxhp; h++) if (shownPercent(h, maxhp) === before) hs.push(h);
        const chance = (cr: boolean): number | null => {
          let hit = 0, total = 0;
          for (const h of hs) {
            const p2 = withCandidate(pos, oppSide, species, c);
            const s = p2.sides[oppSide]; s.mons[s.active].hp = h;
            let rolls: number[] | null;
            try { rolls = damageRolls(p2, ourSide, ourMove, cr, targetLater); } catch { return null; }
            if (!rolls) { total += 16; continue; }
            const healed = (x: number) => !heal || x <= 0 || x >= maxhp ? x : Math.min(maxhp, x + Math.round(maxhp * heal[0] / heal[1]));
            const res = resFor?.(c);
            for (const d0 of rolls) { const d = endure(h) ? Math.min(d0, h - 1) : d0; total++; const [x, r2] = eatSitrusNow(h - d, maxhp, res); if (shownPercent(applyResidual(healed(x), maxhp, r2), maxhp) === after) hit++; }
          }
          return total ? hit / total : 0;
        };
        const armor = ['battlearmor', 'shellarmor'].includes(toID(c.ability));
        if (crit !== undefined || pc === 0 || armor) { const x = chance(!!crit && !armor); p = x ?? 0; }
        else if (pc >= 1) { p = chance(true) ?? 0; }
        else { const n = chance(false), y = chance(true); p = n === null || y === null ? 0 : (1 - pc) * n + pc * y; }
        cache.set(key, p);
        return p;
      },
    };
  }

  /**
   * 手がかり：相手の技で、こちらのHPが before から after（実数）になった。crit は急所の表示があったか。
   * crit が undefined（入れていない＝分からない）なら、急所でない場合と急所の場合を、急所の確率で混ぜる（候補の持ち物・特性で確率が変わる）。
   */
  // res：ダメージ（と回復の技）の後、ターンの終わりまでのこちらの HP の増減（こちらの持ち物・状態異常・天気等。分かっているもの）
  // afterHit：相手の技の後、ターンの終わりの前に、候補ごとに変わるこちらの HP の増減（こちらの接触技に相手のゴツゴツメット・さめはだ、こちらのいのちのたま等）
  function clueDamageFromOpp(pos: Position, ourSide: 0 | 1, species: string, oppMove: string, before: number, after: number, crit: boolean | undefined, heal?: [number, number], res?: Residual, afterHit?: (c: SetCand, x: number, max: number) => number, targetLater: boolean | null = null): Clue {
    const cache = new Map<string, number>();
    const oppSide = (1 - ourSide) as 0 | 1;
    const mv = dex.moves.get(oppMove);
    return {
      label: `相手の ${oppMove} でこちらのHPが ${before} → ${after}${heal ? '（こちらの回復の後）' : ''}${res ? '（ターンの終わりの増減の後）' : ''}${crit ? '（急所）' : crit === false ? '（急所でない）' : ''}`,
      like: (c: SetCand) => {
        const as = attackStat(mv);
        const hpMatters = HP_SENSITIVE_AB.has(toID(c.ability)) || HP_POWER_MOVES.has(mv.id) || !!dex.items.get(c.item).megaStone;
        const key = as ? JSON.stringify([c.item, c.ability, natEff(c.nature, as), (c.evs as any)[as], hpMatters ? c.evs.hp : -1]) : JSON.stringify([c.item, c.ability, c.nature, c.evs]);
        let p = cache.get(key);
        if (p !== undefined) return p;
        const p2 = withCandidate(pos, oppSide, species, { ...c, moves: [oppMove] });
        const s = p2.sides[ourSide]; s.mons[s.active].hp = before;
        const ours = p2.sides[ourSide].mons[p2.sides[ourSide].active];
        const ourMax = dex.species.get(ours.set.species).baseStats.hp + ours.set.evs.hp + 75;
        const endure = before === ourMax && (ours.set.ability === 'sturdy' || (ours.set.item === 'focussash' && !ours.itemGone));
        // 打つ側（相手）の HP は画面の % しか分からないので、その % に当たる HP の値を等しくありうるとして数える
        // （げきりゅう・もうか等の HP 1/3 以下で強くなる特性や、ふんか等の HP で威力が変わる技は、HP の値で結果が変わる。2026-12-01 種45）
        const om0 = pos.sides[oppSide].mons[pos.sides[oppSide].active];
        const oldMax = dex.species.get(om0.set.species).baseStats.hp + (om0.set.evs?.hp ?? 0) + 75;
        const candMax = dex.species.get(species).baseStats.hp + c.evs.hp + 75;
        const pct = shownPercent(om0.hp, oldMax);
        const hs: number[] = [];
        if (om0.hp > 0) for (let h = 1; h <= candMax; h++) if (shownPercent(h, candMax) === pct) hs.push(h);
        if (!hs.length) hs.push(p2.sides[oppSide].mons[p2.sides[oppSide].active].hp);
        const rollsAt = (h: number, cr: boolean): number[] | null => {
          const sd = p2.sides[oppSide]; sd.mons[sd.active].hp = h;
          try { return damageRolls(p2, oppSide, oppMove, cr, targetLater); } catch { return null; }
        };
        const chance = (cr: boolean) => {
          // 回復の技は、倒れていなければ（満タンなら失敗）ダメージの後に最大HP×割合を四捨五入して回復する
          const healed = (x: number) => !heal || x <= 0 || x >= ourMax ? x : Math.min(ourMax, x + Math.round(ourMax * heal[0] / heal[1]));
          const after1 = (d: number) => {
            const [x, r2] = eatSitrusNow(Math.max(0, before - (endure ? Math.min(d, before - 1) : d)), ourMax, res);
            let y = healed(x);
            if (afterHit) { y = afterHit(c, y, ourMax); }
            const [z, r3] = eatSitrusNow(y, ourMax, r2);
            return applyResidual(z, ourMax, r3);
          };
          const fit = (rolls: number[] | null) => rolls ? rolls.filter(d => after1(d) === after).length / 16 : 0;
          // 両端の HP で同じダメージなら、間も同じとして1回だけ数える
          const lo = rollsAt(hs[0], cr), hi = hs.length > 1 ? rollsAt(hs[hs.length - 1], cr) : lo;
          if (JSON.stringify(lo) === JSON.stringify(hi)) return fit(lo);
          let sum = 0; for (const h of hs) sum += fit(rollsAt(h, cr));
          return sum / hs.length;
        };
        const armor = ['battlearmor', 'shellarmor'].includes(toID(ours.set.ability));
        if (crit !== undefined || armor) p = chance(!!crit && !armor);
        else {
          let stage = (mv.critRatio ?? 1) - 1;
          if (['scopelens', 'razorclaw'].includes(toID(c.item))) stage++;
          if (toID(c.ability) === 'superluck') stage++;
          const pc = mv.willCrit ? 1 : [1 / 24, 1 / 8, 1 / 2][stage] ?? 1;
          p = pc >= 1 ? chance(true) : (1 - pc) * chance(false) + pc * chance(true);
        }
        cache.set(key, p);
        return p;
      },
    };
  }

  return { damageRolls, oppFirstProb, clueOrder, clueDamageToOpp, clueDamageFromOpp, withCandidate };
}
