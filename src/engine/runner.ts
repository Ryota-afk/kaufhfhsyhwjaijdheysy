// エンジンの入口：盤面（Position）を Showdown の Battle 上に再現し、行動を打って結果（Outcome）を読み出す。
// Showdown 本体（PS）は外から渡す（Node では vendor/showdown、ブラウザでは段階4で組み立てる）。
import type { Position, PosMon, Action, Outcome, OutcomeMon, PosSide, PosVolatiles } from './position.ts';
import { TRACKED_VOLATILES, TRACKED_SIDE, toID } from './position.ts';

export function makeRunner(PS: any, FORMAT: string) {
  const dex = PS.Dex.forFormat(FORMAT);

  function toSet(m: PosMon) {
    return {
      name: '', species: m.set.species, item: m.set.item, ability: m.set.ability, nature: m.set.nature,
      evs: m.set.evs, ivs: { hp: 31, atk: 31, def: 31, spa: 31, spd: 31, spe: 31 }, moves: m.set.moves, level: 50, gender: 'M',
    };
  }

  /** Showdown の Pokemon が、盤面の何番かを返す（元の種族名で対応させる）。 */
  function indexOf(side: PosSide, p: any): number {
    const base = toID(p.baseSpecies.baseSpecies);
    return side.mons.findIndex(m => toID(dex.species.get(m.set.species).baseSpecies) === base);
  }

  class ShowdownRunner {
    battle: any;
    // 盤面を組み立て終えた時点の記録の行数。これより前の行（先発を出す・メガシンカの姿にする・ひでり等の「出たとき」の効果）は、
    // 組み立てのための行で、そのターンに起きたことではない
    logStart = 0;
    pos: Position;
    /** raw が true なら、対戦の始まり（先発が出た直後、特性の効果も入った状態）のまま、盤面の状態で上書きしない。 */
    constructor(pos: Position, seed: number, raw = false) {
      this.pos = pos;
      const s = [seed & 0xffff, (seed >>> 16) & 0xffff, (seed * 7 + 13) & 0xffff, (seed * 31 + 101) & 0xffff];
      const b = new PS.Battle({ formatid: FORMAT, seed: s.join(',') });
      this.battle = b;
      b.setPlayer('p1', { name: 'p1', team: PS.Teams.pack(pos.sides[0].mons.map(toSet)) });
      b.setPlayer('p2', { name: 'p2', team: PS.Teams.pack(pos.sides[1].mons.map(toSet)) });
      // 先発を盤面の active にする並びで選ぶ
      for (const [i, side] of pos.sides.entries()) {
        const order = [side.active, ...[0, 1, 2].filter(x => x !== side.active)].map(x => x + 1).join('');
        b.choose(i === 0 ? 'p1' : 'p2', `team ${order}`);
      }
      if (!raw) this.applyState();
      this.logStart = b.log.length;
    }

    /** 今の Showdown の状態を、盤面の形に戻す（相手の HP は実数のまま）。追う一時的な状態は PosVolatiles にあるものだけ。 */
    toPosition(): Position {
      const b = this.battle;
      const sides = b.sides.map((side: any, si: number) => {
        const ps = this.pos.sides[si];
        const mons = ps.mons.map((m0: PosMon) => ({ ...m0 }));
        // 場のポケモンは場の位置（side.active）から取る。倒れたポケモンは「場にいる」印（isActive）が外れるが、交代先を選ぶまでは場の位置に残る
        // （前は isActive で探していたので、倒れたときはターンの始めの場のポケモンのままになり、交代技で出てすぐ倒れたポケモンを見失った）
        let active = side.active[0] ? indexOf(ps, side.active[0]) : ps.active;
        for (const p of side.pokemon) {
          const i = indexOf(ps, p);
          const m: PosMon = { set: ps.mons[i].set, hp: p.hp, status: p.fainted ? '' : p.status };
          if (p.status === 'slp' || p.status === 'frz') m.statusTime = p.statusState.time;
          if (p.status === 'tox') m.statusTime = p.statusState.stage;
          const boosts: any = {}; for (const [k, v] of Object.entries(p.boosts)) if (v) boosts[k] = v;
          if (Object.keys(boosts).length) m.boosts = boosts;
          if (!p.item && ps.mons[i].set.item) m.itemGone = true;
          else if (p.item && p.item !== toID(ps.mons[i].set.item)) m.heldItem = p.item;
          // へんしん中（メタモン）の姿は盤面の形に残さない（へんしんは盤面の形で表せない）
          if (p.transformed) { /* なし */ }
          else if (p.species.isMega) m.mega = true;
          else if (p.species.id !== toID(ps.mons[i].set.species)) m.forme = p.species.name;
          m.pp = p.moveSlots.map((ms: any) => ms.pp);
          if (p.isActive) {
            if (p.lastMove?.id) m.lastMove = p.lastMove.id;
            if (p.activeMoveActions) m.moveActions = p.activeMoveActions;
            if (p.activeTurns) m.activeTurns = p.activeTurns;
          }
          if (p.isActive) {
            active = i;
            const v: PosVolatiles = {}; const vv = p.volatiles;
            if (vv.substitute) v.substitute = vv.substitute.hp;
            if (vv.confusion) v.confusion = vv.confusion.time;
            if (vv.leechseed) v.leechseed = true;
            if (vv.taunt) v.taunt = vv.taunt.duration;
            if (vv.choicelock) v.choicelock = vv.choicelock.move;
            if (vv.yawn) v.yawn = vv.yawn.duration;
            if (vv.focusenergy) v.focusenergy = true;
            if (vv.curse) v.curse = true;
            if (vv.encore?.move) v.encore = { move: vv.encore.move, turns: vv.encore.duration ?? 3 };
            if (vv.disable?.move) v.disable = { move: vv.disable.move, turns: vv.disable.duration ?? 4 };
            if (vv.lockedmove?.move) v.lockedmove = { move: vv.lockedmove.move, turns: vv.lockedmove.duration ?? 2, trueDuration: vv.lockedmove.trueDuration ?? 2 };
            if (vv.partiallytrapped) v.bound = { move: vv.partiallytrapped.sourceEffect?.id ?? 'wrap', turns: vv.partiallytrapped.duration ?? 4, divisor: vv.partiallytrapped.boundDivisor ?? 8 };
            if (vv.stall) v.stall = { counter: vv.stall.counter ?? 3, turns: vv.stall.duration ?? 2 };
            if (vv.healblock) v.healblock = vv.healblock.duration ?? 5;
            if (vv.perishsong) v.perishsong = vv.perishsong.duration ?? 4;
            if (vv.flashfire) v.flashfire = true;
            if (vv.twoturnmove?.move) v.twoturn = { move: vv.twoturnmove.move, turns: vv.twoturnmove.duration ?? 2 };
            // 「動けなかった」側を止めるために置いた反動（stall）は残さない
            if (vv.mustrecharge && !vv.mustrecharge.stallMarker) v.recharge = vv.mustrecharge.duration ?? 1;
            if (p.types.join('/') !== p.species.types.join('/')) v.types = [...p.types];
            // 特性が変わっている（トレースで写した・スキルスワップ等）。場から下がると戻る（へんしん中は残さない）
            if (!p.transformed && p.ability !== p.baseAbility) v.ability = p.ability;
            // へんしん：へんしんした相手の種族名（相手の側で同じ姿のポケモン）。前は残さず、作り直すとへんしんが消えるか、かわりものが組み立てのときの相手に
            // へんしんし直していた（2026-12-02、前の案の4）
            if (p.transformed) { const foe = b.sides[1 - si].pokemon.find((q: any) => q.species.name === p.species.name); if (foe) v.transformInto = foe.species.name; }
            if (p.abilityState?.protean || p.abilityState?.libero) v.proteanUsed = true;
            if (vv.unburden) v.unburden = true;
            if (p.abilityState?.fallen) v.fallen = p.abilityState.fallen;
            if (vv.glaiverush) v.glaiverush = true;
            if (p.ability === 'slowstart' && p.abilityState) v.slowStart = p.abilityState.counter ?? 0;
            if (Object.keys(v).length) m.vol = v;
          }
          mons[i] = m;
        }
        const sc = side.sideConditions, cond: any = {};
        if (sc.stealthrock) cond.stealthrock = true;
        if (sc.spikes) cond.spikes = sc.spikes.layers;
        if (sc.toxicspikes) cond.toxicspikes = sc.toxicspikes.layers;
        if (sc.stickyweb) cond.stickyweb = true;
        for (const k of ['reflect', 'lightscreen', 'auroraveil', 'tailwind']) if (sc[k]) cond[k] = sc[k].duration;
        // ねがいごとは場所の状態（slotConditions）。ターンの終わりに残っているものは、次のターンの終わりに回復する
        const wish = side.slotConditions?.[0]?.wish;
        if (wish) cond.wish = wish.hp;
        if (side.slotConditions?.[0]?.healingwish) cond.healingwish = true;
        const megaUsed = side.pokemon.some((p: any) => p.species.isMega) || side.pokemon.every((p: any) => !p.canMegaEvo) && ps.mons.some((m: any) => dex.items.get(m.set.item).megaStone);
        return { mons, active, megaUsed, cond };
      }) as [PosSide, PosSide];
      const f = b.field, field: any = {};
      if (f.weather) field.weather = { id: f.weather, turns: f.weatherState.duration ?? 0 };
      if (f.terrain) field.terrain = { id: f.terrain, turns: f.terrainState.duration ?? 0 };
      if (f.pseudoWeather.trickroom) field.trickroom = f.pseudoWeather.trickroom.duration;
      return { sides, field, turn: b.turn };
    }

    private applyState() {
      const b = this.battle;
      const pos = this.pos;
      // 姿の変化（メガシンカ等）を先に行う。姿が変わると特性の「出たとき」の効果（ひでり・いかく等）が働くので、
      // その後で、場・能力ランク・状態を盤面どおりに置き直す
      for (const [si, ps] of pos.sides.entries()) {
        const side = b.sides[si];
        for (const p of side.pokemon) {
          const m = ps.mons[indexOf(ps, p)];
          if (m.mega) {
            const forme = b.actions.canMegaEvo(p);
            if (!forme) throw new Error(`メガシンカできない：${m.set.species}`);
            p.formeChange(forme, p.getItem(), true);
          }
          if (ps.megaUsed || m.mega) for (const q of side.pokemon) q.canMegaEvo = false;
          if (m.forme && toID(m.forme) !== p.species.id) {
            // ばけのかわ・アイスフェイスがはがれた姿は戻らない（Showdown も永続の姿の変化として扱う）
            const permanent = /-(Busted|Noice)$/.test(m.forme);
            p.formeChange(m.forme, null, permanent);
          }
        }
      }
      // 場（天気・フィールド・トリックルーム）を盤面どおりに置き直す
      b.field.weather = ''; b.field.weatherState = b.initEffectState({ id: '' });
      b.field.terrain = ''; b.field.terrainState = b.initEffectState({ id: '' });
      b.field.pseudoWeather = {};
      const f = pos.field ?? {};
      if (f.weather) { b.field.weather = f.weather.id; b.field.weatherState = b.initEffectState({ id: f.weather.id, duration: f.weather.turns, target: b.field }); }
      if (f.terrain) { b.field.terrain = f.terrain.id; b.field.terrainState = b.initEffectState({ id: f.terrain.id, duration: f.terrain.turns, target: b.field }); }
      if (f.trickroom) b.field.pseudoWeather.trickroom = b.initEffectState({ id: 'trickroom', duration: f.trickroom, target: b.field });

      for (const [si, ps] of pos.sides.entries()) {
        const side = b.sides[si];
        const foe = b.sides[1 - si];
        side.sideConditions = {};
        const c = ps.cond ?? {};
        const put = (id: string, extra: any) => {
          side.sideConditions[id] = b.initEffectState({ id, target: side, source: foe.active[0], sourceSlot: foe.active[0].getSlot(), ...extra });
        };
        if (c.stealthrock) put('stealthrock', {});
        if (c.spikes) put('spikes', { layers: c.spikes });
        if (c.toxicspikes) put('toxicspikes', { layers: c.toxicspikes });
        if (c.stickyweb) put('stickyweb', {});
        if (c.reflect) put('reflect', { duration: c.reflect });
        if (c.lightscreen) put('lightscreen', { duration: c.lightscreen });
        if (c.auroraveil) put('auroraveil', { duration: c.auroraveil });
        if (c.tailwind) put('tailwind', { duration: c.tailwind });
        if (side.slotConditions?.[0]) { delete side.slotConditions[0].wish; delete side.slotConditions[0].healingwish; }
        if (c.healingwish && side.active[0]) side.slotConditions[0].healingwish = b.initEffectState({ id: 'healingwish', target: side, isSlotCondition: true, source: side.active[0], sourceSlot: side.active[0].getSlot() });
        // ねがいごと：次のターンの終わりに働くように、始めたターンを「今のターンの1つ前」にする（Showdown の wish の onResidual）
        if (c.wish && side.active[0]) side.slotConditions[0].wish = b.initEffectState({ id: 'wish', target: side, isSlotCondition: true, source: side.active[0], sourceSlot: side.active[0].getSlot(), hp: c.wish, startingTurn: b.getOverflowedTurnCount() - 1 });

        for (const p of side.pokemon) {
          const i = indexOf(ps, p);
          const m = ps.mons[i];
          if (m.itemGone) { p.item = ''; p.itemState = b.initEffectState({ id: '', target: p }); }
          else if (m.heldItem && m.heldItem !== p.item) { p.item = m.heldItem; p.itemState = b.initEffectState({ id: m.heldItem, target: p }); }
          p.hp = Math.min(m.hp, p.maxhp);
          if (p.hp <= 0) { p.hp = 0; p.fainted = true; p.status = 'fnt'; side.pokemonLeft--; side.totalFainted++; }
          else {
            p.status = m.status;
            const st: any = { id: m.status, target: p };
            if (m.status === 'slp' || m.status === 'frz') { st.time = m.statusTime ?? 2; st.startTime = st.time; }
            if (m.status === 'tox') st.stage = m.statusTime ?? 0;
            p.statusState = b.initEffectState(st);
          }
          // へんしん：盤面どおりにする。組み立てでかわりものが別の相手にへんしんしていれば戻し、決まった相手にへんしんし直す（能力ランク・PP は盤面の値に置き直す）
          if (p.isActive) {
            const want = m.vol?.transformInto;
            if (p.transformed && p.species.name !== want) p.clearVolatile();
            if (want && !p.transformed) { const foe = b.sides[1 - si].pokemon.find((q: any) => q.species.name === want); if (foe) p.transformInto(foe); }
          }
          p.boosts = { atk: 0, def: 0, spa: 0, spd: 0, spe: 0, accuracy: 0, evasion: 0, ...(m.boosts ?? {}) };
          if (m.pp) m.pp.forEach((pp, k) => { if (p.moveSlots[k]) p.moveSlots[k].pp = pp; });
          if (p.isActive) {
            p.lastMove = m.lastMove ? b.dex.getActiveMove(m.lastMove) : null;
            if (m.moveActions !== undefined) p.activeMoveActions = m.moveActions;
            if (m.activeTurns !== undefined) p.activeTurns = m.activeTurns;
          }
          if (p.isActive) {
            p.volatiles = {};
            const v = m.vol ?? {};
            const vol = (id: string, extra: any) => {
              p.volatiles[id] = b.initEffectState({ id, name: dex.conditions.get(id).name, target: p, source: foe.active[0], sourceSlot: foe.active[0].getSlot(), ...extra });
            };
            if (v.substitute) vol('substitute', { hp: v.substitute });
            if (v.confusion) vol('confusion', { time: v.confusion });
            if (v.leechseed) vol('leechseed', {});
            if (v.taunt) vol('taunt', { duration: v.taunt });
            if (v.choicelock) vol('choicelock', { move: toID(v.choicelock) });
            if (v.yawn) vol('yawn', { duration: v.yawn });
            if (v.focusenergy) vol('focusenergy', {});
            if (v.curse) vol('curse', {});
            if (v.encore) vol('encore', { move: toID(v.encore.move), duration: v.encore.turns });
            if (v.disable) vol('disable', { move: toID(v.disable.move), duration: v.disable.turns });
            if (v.lockedmove) vol('lockedmove', { move: toID(v.lockedmove.move), duration: v.lockedmove.turns, trueDuration: v.lockedmove.trueDuration });
            if (v.bound) vol('partiallytrapped', { duration: v.bound.turns, boundDivisor: v.bound.divisor, sourceEffect: dex.moves.get(v.bound.move) });
            if (v.stall) vol('stall', { counter: v.stall.counter, duration: v.stall.turns });
            if (v.healblock) vol('healblock', { duration: v.healblock });
            if (v.perishsong) vol('perishsong', { duration: v.perishsong });
            if (v.flashfire) vol('flashfire', {});
            if (v.twoturn) {
              // Showdown の twoturnmove：技の固定（onLockMove）と、技そのものの状態（そらをとぶ等の見えない状態）の2つ
              const mv = dex.moves.get(v.twoturn.move);
              vol('twoturnmove', { move: mv.id, duration: v.twoturn.turns });
              vol(mv.id, { duration: dex.conditions.get(mv.id).duration, targetLoc: mv.target === 'self' ? p.getLocOf(p) : 1 });
            }
            if (v.recharge) vol('mustrecharge', { duration: v.recharge });
            if (v.types) p.setType(v.types, true);
            // 特性：盤面の特性にする。組み立てで先発を出したときのトレース等で、本当とは違う特性を写していることがあるので、
            // 変わっていない盤面なら元の特性に戻す（前は組み立ての相手を写し直し、メガフーディンがすなかきを写して素早さ2倍になっていた。2026-12-01 種43）
            if (!p.transformed) {
              const wantAbility = v.ability ? toID(v.ability) : p.baseAbility;
              if (p.ability !== wantAbility) { p.ability = wantAbility; p.abilityState = b.initEffectState({ id: wantAbility, target: p }); }
            }
            if (v.proteanUsed && p.abilityState) { p.abilityState.protean = true; p.abilityState.libero = true; }
            if (v.unburden) vol('unburden', {});
            if (v.glaiverush) vol('glaiverush', {});
            if (p.abilityState) p.abilityState.fallen = v.fallen ?? 0;
            // スロースタート：盤面に残りターンがあればそれにする（0 なら終わった状態）
            if (p.ability === 'slowstart' && p.abilityState && v.slowStart !== undefined) { if (v.slowStart > 0) p.abilityState.counter = v.slowStart; else delete p.abilityState.counter; }
          }
        }
      }
      for (const p of b.getAllActive()) p.updateSpeed();
      // 交代できない状態（しめつけ等）を、盤面の状態から計算し直す（Showdown はターンの始めの nextTurn で計算する。sim/battle.ts）
      for (const p of b.getAllActive()) { p.trapped = p.maybeTrapped = false; b.runEvent('TrapPokemon', p); }
      // 選べない技の印（アンコール・かなしばり・こだわりの固定・ちょうはつ等）も、盤面の状態から付け直す（Showdown は nextTurn で付ける）。
      // 前はこれを通していなかったので、作り直した対戦では、こだわりの固定やちょうはつが選べる技に効いていなかった
      for (const p of b.getAllActive()) {
        p.maybeDisabled = false; p.maybeLocked = false;
        for (const ms of p.moveSlots) { ms.disabled = false; ms.disabledSource = ''; }
        b.runEvent('DisableMove', p);
        for (const ms of p.moveSlots) b.singleEvent('DisableMove', b.dex.getActiveMove(ms.id), null, p);
      }
      // 場のポケモンが倒れていて控えが残っている側は、交代先を選ぶ要求にする（死に出しの場面。Showdown と同じく switchFlag で表す）
      let needSwitch = false;
      for (const side of b.sides) {
        const a = side.active[0];
        if (a && a.fainted && side.pokemon.some((q: any) => !q.fainted && !q.isActive)) { a.switchFlag = true; needSwitch = true; }
      }
      // 死に出しの場面は、ターンの終わりの処理（天気のダメージ・たべのこし等）が済んだ後。ターンの途中の印を立てないと、
      // Showdown は交代の後に、ターンの始めと終わりの処理を足してしまう（sim/battle.ts の turnLoop）
      if (needSwitch) b.midTurn = true;
      b.makeRequest(needSwitch ? 'switch' : 'move');
    }

    /** Showdown の選び方の文字列にする。 */
    /**
     * その側の場のポケモンを、このターンは動けないようにする（画面の「動けなかった」：ねむり・ひるみ・まひ・先に倒された等）。
     * Showdown の「反動で動けない」状態（mustrecharge）を付けて要求を作り直す。選べる行動は「反動」だけになり、技は出ない。
     */
    stall(si: number) {
      const b = this.battle, p = b.sides[si].active[0];
      // ねむり・こおりは、Showdown の処理（残りの数え・とける）を通すため、ここでは止めない（止めると、ねむりの残りが減らない）
      if (!p || p.fainted || b.requestState !== 'move' || p.status === 'slp' || p.status === 'frz') return;
      p.volatiles.mustrecharge = b.initEffectState({ id: 'mustrecharge', name: 'mustrecharge', target: p, duration: 2, stallMarker: true });
      b.makeRequest('move');
    }

    choiceString(si: number, a: Action): string {
      const side = this.battle.sides[si];
      if (a.kind === 'move') return `move ${a.slot + 1}${a.mega ? ' mega' : ''}`;
      const k = side.pokemon.findIndex((p: any) => indexOf(this.pos.sides[si], p) === a.to);
      return `switch ${k + 1}`;
    }

    /** 今の要求に対して選べる行動の一覧（Showdown が基準）。 */
    legalActions(si: number): Action[] {
      const side = this.battle.sides[si];
      const req = side.activeRequest;
      if (!req || req.wait) return [];
      const out: Action[] = [];
      const ps = this.pos.sides[si];
      const switches = () => side.pokemon.forEach((p: any, k: number) => {
        if (k >= 1 && !p.fainted && !p.isActive) out.push({ kind: 'switch', to: indexOf(ps, p) });
      });
      // さいきのいのり：交代先を選ぶ要求で、選べるのは倒れたポケモン（選んだポケモンが HP 半分で復活する。Showdown の sim/side.ts）
      if (req.forceSwitch && side.active[0] && side.slotConditions[side.active[0].position]?.revivalblessing) {
        side.pokemon.forEach((p: any) => { if (p.fainted) out.push({ kind: 'switch', to: indexOf(ps, p) }); });
        return out;
      }
      if (req.forceSwitch) { switches(); return out; }
      const act = req.active[0];
      if (act.moves.length === 1 && (act.moves[0].id === 'struggle' || act.moves[0].maxpp === undefined)) {
        // わるあがき、または固定された技（あばれる等）
        out.push({ kind: 'move', slot: 0 });
      } else {
        act.moves.forEach((m: any, k: number) => {
          if (m.disabled) return;
          out.push({ kind: 'move', slot: k });
          if (act.canMegaEvo) out.push({ kind: 'move', slot: k, mega: true });
        });
      }
      // かげふみ・ありじごく等の交代禁止は、Showdown の要求では「交代できないかもしれない」（maybeTrapped）としか出ない（相手の特性は見えないため）。
      // 盤面のポケモンの本当の状態（trapped：true か 'hidden'）で決める（前は交代を選べる手に入れていて、本当の対戦が受け付けなかった）
      if (!act.trapped && !side.active[0]?.trapped) switches();
      return out;
    }

    /** 両者の行動を打ち、途中の交代は「番号の小さい控え」を選んで、次のターンの選択か決着まで進める。 */
    /** prefer：途中の交代で、選べるならこの番号のポケモンを出す（両者それぞれ）。 */
    // prefer：ターンの途中・倒れた後の交代先。revive：さいきのいのりの復活先（決めなければ番号の若い倒れたポケモン）
    /**
     * 両者の行動で1ターン進める。ターンの途中の交代（とんぼがえり・だっしゅつボタン・さいきのいのり等）は prefer / revive の交代先を出す。
     * deferFaint[側] が true なら、その側の倒れた後の交代（死に出し）は出さずに止める（交代先がまだ決まっていないとき。
     * 出すと、勝手に選んだポケモンの「いかく」「ひでり」等が盤面に残る）。Showdown は両方の交代がそろうまで進まないので、どちらかを止めるときは両方止める。
     */
    play(a0: Action | null, a1: Action | null, maxSteps = 6, prefer: [number | null, number | null] = [null, null], revive: [number | null, number | null] = [null, null], deferFaint: [boolean, boolean] = [false, false]) {
      const b = this.battle;
      if (a0) b.choose('p1', this.choiceString(0, a0));
      if (a1) b.choose('p2', this.choiceString(1, a1));
      for (let step = 0; step < maxSteps && !b.ended && b.requestState === 'switch'; step++) {
        // 死に出しの要求（場のポケモンが倒れた側の交代）で、交代先が決まっていない側があれば止める
        if (b.sides.some((side: any, si: number) => deferFaint[si] && side.activeRequest && !side.activeRequest.wait && side.active[0]?.fainted)) break;
        for (let si = 0; si < 2; si++) {
          const side = b.sides[si];
          // 片方の交代先を選ぶと、Showdown は次のターンに進む。そのあと、もう片方に交代を選ばせない
          // （前はここで選ばせていたので、次のターンの選択として交代が先に入り、その側の手が1つずれていた）
          if (b.ended || b.requestState !== 'switch' || !side.activeRequest || side.activeRequest.wait || !side.activeRequest.forceSwitch) continue;
          const opts = this.legalActions(si).filter(x => x.kind === 'switch') as { kind: 'switch'; to: number }[];
          const want = side.active[0] && side.slotConditions[side.active[0].position]?.revivalblessing ? revive[si] : prefer[si];
          opts.sort((x, y) => (x.to === want ? -1 : 0) - (y.to === want ? -1 : 0) || x.to - y.to);
          b.choose(side.id, opts.length ? this.choiceString(si, opts[0]) : 'pass');
        }
      }
    }

    outcome(): Outcome {
      const b = this.battle;
      const sides = b.sides.map((side: any, si: number) => {
        const ps = this.pos.sides[si];
        const mons: OutcomeMon[] = ps.mons.map(() => null as any);
        for (const p of side.pokemon) {
          const i = indexOf(ps, p);
          const boosts = Object.entries(p.boosts).filter(([, v]) => v).map(([k, v]) => `${k}${(v as number) > 0 ? '+' : ''}${v}`).join(',');
          let status = p.fainted ? 'fnt' : p.status;
          if (status === 'slp' || status === 'frz') status += p.statusState.time;
          if (status === 'tox') status += p.statusState.stage;
          const vols = p.isActive ? volString(p.volatiles) : '';
          mons[i] = { hp: p.hp, status, boosts, item: p.item, species: p.species.id, vols };
        }
        const cond: Record<string, number> = {};
        for (const id of TRACKED_SIDE) {
          const s = side.sideConditions[id] ?? side.slotConditions?.[0]?.[id];
          if (s) cond[id] = s.layers ?? s.duration ?? 1;
        }
        return { active: indexOf(ps, side.active[0]), cond, mons };
      });
      const w = b.winner ? (b.winner === 'p1' ? 0 : b.winner === 'p2' ? 1 : null) : null;
      return {
        ended: !!b.ended, winner: w, sides,
        field: {
          weather: b.field.weather, weatherTurns: b.field.weatherState.duration ?? 0,
          terrain: b.field.terrain, terrainTurns: b.field.terrainState.duration ?? 0,
          trickroom: b.field.pseudoWeather.trickroom?.duration ?? 0,
        },
      };
    }
  }

  return ShowdownRunner;
  }

  export type Runner = InstanceType<ReturnType<typeof makeRunner>>;

  function volString(v: Record<string, any>): string {
    const parts: string[] = [];
    for (const id of TRACKED_VOLATILES) {
      const s = v[id];
      if (!s) continue;
      let x = '';
      if (id === 'substitute') x = String(s.hp);
      else if (id === 'confusion') x = String(s.time);
      else if (id === 'choicelock') x = s.move;
      else if (id === 'stall') x = String(s.counter);
      else if (s.duration !== undefined) x = String(s.duration);
      parts.push(x ? `${id}:${x}` : id);
    }
    return parts.join(',');
  }
