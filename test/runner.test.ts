import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ShowdownRunner } from '../tools/compare/showdown-adapter.ts';
import { genPosition, Rng } from '../tools/compare/gen.ts';
import { loadShowdown, FORMAT } from '../tools/showdown/load.ts';

test('盤面の形に戻す：盤面から作った対戦を戻すと、もとの盤面と同じ結果になる（200盤面）', () => {
  const PS = loadShowdown(); const dex = PS.Dex.forFormat(FORMAT);
  const teams = JSON.parse(readFileSync('data/seed/teams_m7.json', 'utf8')).filter((t: any) => t.mons.every((m: any) => m.ability) && t.rank !== 59);
  const rng = new Rng(3);
  let n = 0;
  for (let k = 0; k < 200; k++) {
    const pos = genPosition(rng, teams, dex);
    let r; try { r = new ShowdownRunner(pos, 1); } catch { continue; }
    const back = r.toPosition();
    // 戻した盤面から作り直しても、同じ種で打った結果が同じになる
    const a = new ShowdownRunner(pos, 7), b = new ShowdownRunner(back, 7);
    const la = a.legalActions(0), lb = b.legalActions(0);
    assert.deepEqual(lb, la);
    const act0 = la[0], act1 = a.legalActions(1)[0];
    a.play(act0, act1); b.play(act0, act1);
    assert.deepEqual(b.outcome(), a.outcome(), `盤面${k}`);
    n++;
  }
  assert.ok(n > 150);
});

test('メガシンカ済みの盤面：姿が変わったときの特性（ひでり・いかく）で、盤面にない天気や能力ランクが付かない', () => {
  const mon = (species: string, item: string, ability: string, moves: string[], extra: any = {}) => ({ set: { species, item, ability, nature: 'Hardy', evs: { hp: 0, atk: 0, def: 0, spa: 0, spd: 0, spe: 0 }, moves }, hp: 150, status: '' as const, ...extra });
  const pos: any = { sides: [
    { mons: [mon('Primarina', 'sitrusberry', 'torrent', ['aquajet'])], active: 0 },
    { mons: [mon('Charizard', 'charizarditey', 'blaze', ['flamethrower'], { mega: true })], active: 0, megaUsed: true },
  ], field: {} };
  const r = new ShowdownRunner(pos, 1);
  assert.equal(r.battle.field.weather, '');
  assert.equal(r.battle.sides[1].active[0].species.name, 'Charizard-Mega-Y');
  const pos2: any = { sides: [
    { mons: [mon('Primarina', 'sitrusberry', 'torrent', ['aquajet'])], active: 0 },
    { mons: [mon('Manectric', 'manectite', 'static', ['thunderbolt'], { mega: true })], active: 0, megaUsed: true },
  ], field: {} };
  const r2 = new ShowdownRunner(pos2, 1);
  assert.equal(r2.battle.sides[0].active[0].boosts.atk, 0);
});

test('死に出しの場面：場のポケモンが倒れていて控えがあれば、交代先を選ぶ要求になり、選ぶと次のターンの技の要求になる', () => {
  const mon = (species: string, item: string, ability: string, moves: string[], hp = 150) => ({ set: { species, item, ability, nature: 'Hardy', evs: { hp: 0, atk: 0, def: 0, spa: 0, spd: 0, spe: 0 }, moves }, hp, status: '' as const });
  const pos: any = { sides: [
    { mons: [mon('Kleavor', 'focussash', 'sharpness', ['stoneaxe'], 0), mon('Salamence', 'leftovers', 'intimidate', ['dragonclaw']), mon('Garchomp', 'lifeorb', 'roughskin', ['earthquake'])], active: 0, cond: { stealthrock: true } },
    { mons: [mon('Hippowdon', 'leftovers', 'sandstream', ['earthquake'])], active: 0 },
  ], field: {} };
  const r = new ShowdownRunner(pos, 1);
  const l0 = r.legalActions(0), l1 = r.legalActions(1);
  assert.deepEqual(l0, [{ kind: 'switch', to: 1 }, { kind: 'switch', to: 2 }]);
  assert.equal(l1.length, 0);
  r.play({ kind: 'switch', to: 1 }, null);
  const p = r.toPosition();
  assert.equal(p.sides[0].active, 1);
  // ステルスロック（ドラゴン・ひこうに1/4……ボーマンダはひこうで2倍：最大HPの1/4）を受けている
  const sal = p.sides[0].mons[1];
  assert.ok(sal.hp < 171, `HP ${sal.hp}`);
  assert.ok(r.legalActions(0).some(a => a.kind === 'move'));
});

test('さいきのいのり：選べるのは倒れたポケモンだけ。選んだポケモンが最大 HP の半分で復活し、場には出ない', () => {
  const mon = (species: string, moves: string[], hp = 999) => ({ set: { species, item: '', ability: 'pickup', nature: 'Jolly', evs: { hp: 32, atk: 0, def: 0, spa: 0, spd: 0, spe: 32 }, moves }, hp, status: '' as any });
  const pos: any = { sides: [
    { mons: [mon('Pawmot', ['revivalblessing', 'nuzzle']), mon('Garchomp', ['earthquake'], 0), mon('Kleavor', ['stoneaxe'])], active: 0 },
    { mons: [mon('Blissey', ['softboiled']), mon('Toxapex', ['recover']), mon('Corviknight', ['roost'])], active: 0 },
  ] };
  pos.sides[0].mons[0].set.ability = 'voltabsorb';
  pos.sides[1].mons.forEach((m: any) => { m.set.ability = 'naturalcure'; });
  pos.sides[1].mons[1].set.ability = 'regenerator'; pos.sides[1].mons[2].set.ability = 'pressure';
  const r = new ShowdownRunner(pos, 1);
  r.play({ kind: 'move', slot: 0 }, { kind: 'move', slot: 0 }, 0);
  assert.equal(r.battle.requestState, 'switch');
  assert.deepEqual(r.legalActions(0), [{ kind: 'switch', to: 1 }], '倒れたガブリアスだけ');
  r.play(null, null, 6, [null, null], [1, null]);
  const out = r.outcome();
  assert.equal(out.sides[0].active, 0, '場はパーモットのまま');
  const g = r.battle.sides[0].pokemon.find((p: any) => p.species.name === 'Garchomp');
  assert.equal(g.fainted, false);
  assert.equal(g.hp, Math.floor(g.maxhp / 2));
});

test('盤面に残す状態（2026-11-29 に足した）：アンコール・げきりん・しめつけが、盤面の形を通しても次のターンに効く', () => {
  const mon = (species: string, ability: string, moves: string[], spe = 32) => ({ set: { species, item: '', ability, nature: 'Hardy', evs: { hp: 32, atk: 0, def: 0, spa: 0, spd: 0, spe }, moves }, hp: 999, status: '' as any });
  // アンコール：こちらのアシレーヌ（速い）が、前のターンにつるぎのまいを使った相手にアンコール
  let pos: any = { sides: [
    { mons: [mon('Primarina', 'torrent', ['moonblast', 'encore']), mon('Kleavor', 'sharpness', ['stoneaxe'])], active: 0 },
    { mons: [mon('Slowbro', 'owntempo', ['swordsdance', 'earthquake', 'outrage'], 0), mon('Toxapex', 'regenerator', ['infestation', 'recover'], 0)], active: 0 },
  ] };
  let r = new ShowdownRunner(pos, 1);
  r.play({ kind: 'move', slot: 0 }, { kind: 'move', slot: 0 });   // ムーンフォース／つるぎのまい
  r.play({ kind: 'move', slot: 1 }, { kind: 'move', slot: 1 });   // アンコール（先に当たる）／じしん（アンコールでつるぎのまいになる）
  let back = r.toPosition();
  assert.equal(back.sides[1].mons[back.sides[1].active].vol?.encore?.move, 'swordsdance');
  r = new ShowdownRunner(back, 2);
  assert.deepEqual(r.legalActions(1).filter(a => a.kind === 'move'), [{ kind: 'move', slot: 0 }], 'つるぎのまいしか選べない');
  // げきりん：相手が使うと、次のターンもげきりんだけ
  r = new ShowdownRunner(pos, 3);
  r.play({ kind: 'move', slot: 0 }, { kind: 'move', slot: 2 });
  back = r.toPosition();
  const lm = back.sides[1].mons[back.sides[1].active].vol?.lockedmove;
  if (lm && lm.trueDuration > 1) {
    r = new ShowdownRunner(back, 4);
    assert.equal(r.legalActions(1).length, 1, 'げきりんで固定（選べるのは1つ）');
  }
  // しめつけ：相手のドヒドイデのまとわりつくを受けると、こちらは交代できない
  pos = { sides: [pos.sides[0], { mons: [pos.sides[1].mons[1], pos.sides[1].mons[0]], active: 0 }] };
  r = new ShowdownRunner(pos, 5);
  r.play({ kind: 'move', slot: 0 }, { kind: 'move', slot: 0 });
  back = r.toPosition();
  assert.ok(back.sides[0].mons[back.sides[0].active].vol?.bound, 'しめつけが盤面に残る');
  r = new ShowdownRunner(back, 6);
  assert.ok(!r.legalActions(0).some(a => a.kind === 'switch'), '交代できない');
});

test('最後に出した技・場に出てからの技の回数が盤面に残る：作り直した対戦で、先に動くアンコールが当たり、ねこだましは2回目から選べない', () => {
  const mon = (species: string, ability: string, moves: string[], spe = 32) => ({ set: { species, item: '', ability, nature: 'Hardy', evs: { hp: 32, atk: 0, def: 0, spa: 0, spd: 0, spe }, moves }, hp: 999, status: '' as any });
  const pos: any = { sides: [
    { mons: [mon('Primarina', 'torrent', ['moonblast', 'encore']), mon('Kleavor', 'sharpness', ['stoneaxe'])], active: 0 },
    { mons: [mon('Slowbro', 'owntempo', ['swordsdance', 'earthquake', 'fakeout'], 0), mon('Toxapex', 'regenerator', ['recover'], 0)], active: 0 },
  ] };
  let r = new ShowdownRunner(pos, 1);
  r.play({ kind: 'move', slot: 0 }, { kind: 'move', slot: 0 });   // ムーンフォース／つるぎのまい
  const back = r.toPosition();
  const opp = back.sides[1].mons[back.sides[1].active];
  assert.equal(opp.lastMove, 'swordsdance');
  // 作り直した対戦で、先に動くアンコールが当たる（前は「最後に出した技なし」で失敗していた）
  r = new ShowdownRunner(back, 2);
  r.play({ kind: 'move', slot: 1 }, { kind: 'move', slot: 1 });
  assert.equal(r.toPosition().sides[1].mons[0].vol?.encore?.move, 'swordsdance');
  // ねこだましは、場に出てから2回目の技では選べない（この版の Showdown は選べない技にする）
  r = new ShowdownRunner(back, 3);
  assert.ok(!r.legalActions(1).some(a => a.kind === 'move' && a.slot === 2), 'ねこだましを選べない');
  // 出てすぐの盤面（技の回数なし）なら選べる
  r = new ShowdownRunner(pos, 4);
  assert.ok(r.legalActions(1).some(a => a.kind === 'move' && a.slot === 2), '出てすぐならねこだましを選べる');
});

test('ためる技と天気・反動（2026-11-30）：晴れのソーラービーム・雨のエレクトロビームはためずに打つ。ためた状態と反動は盤面の形を通しても次のターンに効く', async () => {
  const { loadShowdownCopy } = await import('../tools/showdown/load.ts');
  const { applySpeedLayer } = await import('../src/engine/fast.ts');
  const { makeRunner } = await import('../src/engine/runner.ts');
  const FAST = loadShowdownCopy(); applySpeedLayer(FAST, FAST.Battle, FORMAT);
  const FastRunner = makeRunner(FAST, FORMAT);
  const mon = (species: string, ability: string, moves: string[]) => ({ set: { species, item: 'leftovers', ability, nature: 'Hardy', evs: { hp: 0, atk: 0, def: 0, spa: 0, spd: 0, spe: 0 }, moves }, hp: 400, status: '' as const });
  const posOf = (moves: string[], weather?: string): any => ({ sides: [
    { mons: [mon('Archaludon', 'stamina', moves)], active: 0 },
    { mons: [mon('Snorlax', 'thickfat', ['splash'])], active: 0 },
  ], field: weather ? { weather: { id: weather, turns: 5 } } : {} });
  // 記録係の Showdown と、探索の Showdown（速さの層つき）の両方で確かめる
  for (const [name, R] of [['記録係', ShowdownRunner], ['探索', FastRunner]] as const) {
    // 探索の Showdown は記録の行を書かない（src/engine/fast.ts）ので、相手の HP と盤面の状態で確かめる
    const oppHp = (r: any) => r.battle.sides[1].active[0].hp;
    const fired = (r: any, _mv: string) => oppHp(r) < 400 && !r.toPosition().sides[0].mons[0].vol?.twoturn;
    // 晴れのソーラービーム：ためずに当たる
    let r: any = new R(posOf(['solarbeam'], 'sunnyday'), 1); r.play({ kind: 'move', slot: 0 }, { kind: 'move', slot: 0 });
    assert.ok(fired(r, 'Solar Beam'), `${name}：晴れのソーラービーム`);
    // 雨のエレクトロビーム：ためずに当たる（とくこう+1 も付く）
    r = new R(posOf(['electroshot'], 'raindance'), 1); r.play({ kind: 'move', slot: 0 }, { kind: 'move', slot: 0 });
    assert.ok(fired(r, 'Electro Shot'), `${name}：雨のエレクトロビーム`);
    // 天気なしのエレクトロビーム：ためる（とくこう+1）。盤面の形に戻して作り直すと、次のターンはその技だけ選べて、打つとダメージ
    r = new R(posOf(['electroshot', 'flashcannon']), 1); r.play({ kind: 'move', slot: 0 }, { kind: 'move', slot: 0 });
    const back = r.toPosition();
    assert.equal(back.sides[0].mons[0].vol?.twoturn?.move, 'electroshot', `${name}：ためた状態が残る`);
    assert.equal(back.sides[0].mons[0].boosts?.spa, 1, `${name}：ためたときにとくこう+1`);
    r = new R(back, 2);
    assert.deepEqual(r.legalActions(0), [{ kind: 'move', slot: 0 }], `${name}：次のターンはためた技だけ`);
    r.play({ kind: 'move', slot: 0 }, { kind: 'move', slot: 0 });
    assert.ok(oppHp(r) < 400, `${name}：次のターンに当たる`);
    // はかいこうせん：次のターンは動けない（反動）。「動けなかった」用の止め（stall）は残さない
    r = new R(posOf(['hyperbeam']), 1); r.play({ kind: 'move', slot: 0 }, { kind: 'move', slot: 0 });
    const rb = r.toPosition();
    assert.ok(rb.sides[0].mons[0].vol?.recharge, `${name}：反動が残る`);
    const hpBefore = rb.sides[1].mons[0].hp;
    r = new R(rb, 2); r.play(r.legalActions(0)[0], { kind: 'move', slot: 0 });
    assert.ok(oppHp(r) >= hpBefore, `${name}：反動で動けない（相手の HP が減らない。たべのこしで増えるのはよい）`);
    assert.ok(!r.toPosition().sides[0].mons[0].vol?.recharge, `${name}：反動は1ターンで終わる`);
    r = new R(posOf(['flashcannon']), 1); r.stall(0); r.play(null, { kind: 'move', slot: 0 });
    assert.ok(!r.toPosition().sides[0].mons[0].vol?.recharge, `${name}：止めは残らない`);
  }
});

test('特性の変化が盤面に残る（2026-12-01 種43）：トレースで写した特性は次のターンも同じ。変わっていない盤面では、組み立てのトレースで写し直さない', async () => {
  const { makeRunner } = await import('../src/engine/runner.ts');
  const PS = loadShowdown(); const Runner = makeRunner(PS, FORMAT);
  const mk = (species: string, item: string, ability: string, moves: string[]) => ({ set: { species, item, ability, nature: 'Timid', evs: { hp: 0, atk: 0, def: 0, spa: 32, spd: 0, spe: 32 }, moves }, hp: 999, status: '' as any });
  const pos: any = { sides: [{ mons: [mk('Excadrill', 'lifeorb', 'Sand Rush', ['swordsdance']), mk('Tyranitar', '', 'Sand Stream', ['crunch']), mk('Gyarados', '', 'Intimidate', ['waterfall'])], active: 0 },
    { mons: [{ ...mk('Alakazam', 'alakazite', 'Magic Guard', ['nastyplot']), mega: true }, mk('Greninja', '', 'Protean', ['surf']), mk('Garchomp', '', 'Rough Skin', ['earthquake'])], active: 0, megaUsed: true }],
    field: { weather: { id: 'sandstorm', turns: 4 } } };
  for (const ability of ['sandstream', undefined]) {
    pos.sides[1].mons[0].vol = ability ? { ability } : undefined;
    const r = new Runner(pos, 1);
    const p = r.battle.sides[1].active[0];
    // 写した特性があればそれ、なければメガフーディンの元の特性（トレース）。組み立てで出たドリュウズのすなかきを写していない
    assert.equal(p.ability, ability ?? 'trace');
    r.play({ kind: 'move', slot: 0 } as any, { kind: 'move', slot: 0 } as any);
    // すなあらしのすなかきで、ドリュウズが先に動く
    assert.ok(r.battle.log.slice(r.logStart).find((l: string) => l.startsWith('|move|'))!.startsWith('|move|p1a: Excadrill'));
    assert.equal(r.toPosition().sides[1].mons[0].vol?.ability, ability);
  }
});

test('へんしんが盤面に残る（2026-12-02）：かわりもののメタモンがへんしんした相手は、相手が交代した後に作り直しても同じ', async () => {
  const { makeRunner } = await import('../src/engine/runner.ts');
  const PS = loadShowdown(); const Runner = makeRunner(PS, FORMAT);
  const ev = { hp: 32, atk: 0, def: 32, spa: 0, spd: 2, spe: 0 };
  const mk = (species: string, ability: string, moves: string[]) => ({ set: { species, item: '', ability, nature: 'Bold', evs: ev, moves }, hp: 999, status: '' as any });
  const pos: any = { sides: [{ mons: [mk('Ditto', 'Imposter', ['transform']), mk('Snorlax', 'Thick Fat', ['bodyslam']), mk('Clefable', 'Magic Guard', ['moonblast'])], active: 0 },
    { mons: [mk('Garchomp', 'Rough Skin', ['earthquake', 'dragonclaw']), mk('Corviknight', 'Pressure', ['bravebird']), mk('Gengar', 'Cursed Body', ['shadowball'])], active: 0 }] };
  const r0 = new Runner(pos, 1, true);
  const p0 = r0.toPosition();
  assert.equal(p0.sides[0].mons[0].vol?.transformInto, 'Garchomp');
  // 相手がアーマーガアに交代した後の盤面で作り直しても、メタモンはガブリアスのまま（技もガブリアスの技）
  p0.sides[1].active = 1;
  const r1 = new Runner(p0, 2);
  const d = r1.battle.sides[0].active[0];
  assert.equal(d.species.name, 'Garchomp');
  assert.deepEqual(d.moveSlots.map((m: any) => m.id), ['earthquake', 'dragonclaw']);
  assert.equal(r1.toPosition().sides[0].mons[0].vol?.transformInto, 'Garchomp');
});

test('スロースタートの残りが盤面に残る（2026-12-02 M-D のレジギガス）：5ターンたって終わった後に作り直しても、素早さ・攻撃が半分に戻らない', async () => {
  const { makeRunner } = await import('../src/engine/runner.ts');
  const PS = loadShowdown(); const Runner = makeRunner(PS, FORMAT);
  const mk = (species: string, ability: string, moves: string[]) => ({ set: { species, item: 'leftovers', ability, nature: 'Jolly', evs: { hp: 32, atk: 32, def: 0, spa: 0, spd: 2, spe: 0 }, moves }, hp: 999, status: '' as any });
  const pos: any = { sides: [{ mons: [mk('Regigigas', 'Slow Start', ['protect', 'bulkup']), mk('Snorlax', 'Thick Fat', ['bodyslam']), mk('Clefable', 'Magic Guard', ['moonblast'])], active: 0 },
    { mons: [mk('Blissey', 'Natural Cure', ['softboiled']), mk('Corviknight', 'Pressure', ['roost']), mk('Gengar', 'Cursed Body', ['shadowball'])], active: 0 }] };
  let p: any = new Runner(pos, 1, true).toPosition();
  assert.equal(p.sides[0].mons[0].vol?.slowStart, 5);
  const spe = (r: any) => r.battle.sides[0].active[0].getStat('spe');
  const full = new Runner({ ...pos, sides: [{ ...pos.sides[0], mons: pos.sides[0].mons.map((m: any, i: number) => i ? m : { ...m, set: { ...m.set, ability: 'Pressure' } }) }, pos.sides[1]] }, 1).battle.sides[0].active[0].getStat('spe');
  // 毎ターン盤面の形を通して作り直しながら進める（対戦中の記録係・探索と同じ）
  for (let t = 0; t < 6; t++) {
    const r = new Runner(p, 10 + t);
    const want = (p.sides[0].mons[0].vol?.slowStart ?? 0) > 0 ? Math.floor(full / 2) : full;
    assert.equal(spe(r), want, `ターン${t} 残り${p.sides[0].mons[0].vol?.slowStart}`);
    r.play({ kind: 'move', slot: 1 } as any, { kind: 'move', slot: 0 } as any);
    p = r.toPosition();
  }
  assert.equal(p.sides[0].mons[0].vol?.slowStart, 0);
});
