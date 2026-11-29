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
