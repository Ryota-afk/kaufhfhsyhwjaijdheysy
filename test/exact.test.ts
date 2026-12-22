// 画像から読んだ型をそのまま使う部品（docs/plan.md の EV-9b）
import test from 'node:test';
import assert from 'node:assert/strict';
import { completeSet, readEnough } from '../src/env/exact.ts';
import { looksDoubles, isDoublesText } from '../src/env/sns.ts';
import { envTableNo, chooseTargets } from '../src/env/targets.ts';

const evs = (hp: number, atk: number, spe: number) => ({ hp, atk, def: 0, spa: 0, spd: 0, spe });
const entry = { name: 'Garchomp', seed: [
  { w: 9, item: 'Sitrus Berry', ability: 'Rough Skin', nature: 'Impish', evs: evs(32, 0, 3), moves: ['Earthquake', 'Stealth Rock', 'Dragon Tail', 'Spikes'] },
  { w: 1, item: 'Choice Scarf', ability: 'Rough Skin', nature: 'Jolly', evs: evs(2, 32, 32), moves: ['Earthquake', 'Outrage', 'Rock Slide', 'Dragon Claw'] },
], generic: [{ pool: ['Earthquake', 'Fire Fang'] }] };

test('読んだ持ち物・技は置きかえず、読めなかったところだけ近い型で補う', () => {
  const s = completeSet({ species: 'garchomp', item: 'choicescarf', moves: ['dragonclaw', 'rockslide', 'poisonjab'] }, entry)!;
  assert.equal(s.item, 'choicescarf');
  assert.deepEqual(s.moves, ['dragonclaw', 'rockslide', 'poisonjab', 'Earthquake']);
  assert.equal(s.nature, 'Jolly'); assert.equal(s.evs.spe, 32); assert.equal(s.ability, 'Rough Skin');
});
test('能力ポイントと性格は、2つとも読めたときだけ使う', () => {
  const m = { species: 'garchomp', item: 'choicescarf', moves: ['earthquake', 'outrage', 'rockslide', 'dragonclaw'] };
  assert.equal(completeSet({ ...m, evs: evs(1, 32, 32), nature: 'adamant' }, entry)!.nature, 'adamant');
  assert.equal(completeSet({ ...m, evs: evs(1, 32, 32) }, entry)!.evs.hp, 2);
});
test('持ち物か技が足りなければ、そのままは使わない', () => {
  assert.equal(readEnough({ species: 'garchomp', moves: ['a', 'b', 'c', 'd'] }), false);
  assert.equal(completeSet({ species: 'garchomp', item: 'choicescarf', moves: ['earthquake'] }, entry), null);
});
test('ダブルの構築を見分ける', () => {
  const p = { moves: ['protect'] }, n = { moves: ['earthquake', 'fakeout'] };
  assert.equal(looksDoubles([p, p, p, n, n, n]), true);
  assert.equal(looksDoubles([p, p, n, n, n, n]), false);
  assert.equal(looksDoubles([n, n, n, n, n, { moves: ['ragepowder'] }]), true);
  assert.equal(isDoublesText('ダブルの構築'), true);
  assert.equal(isDoublesText('ダブルウイング強い'), false);
});
test('読んだ型の表は、一覧の型の表と別の番号になり、並びによらない', () => {
  assert.equal(envTableNo([3, 1, 2], ['b', 'a']), envTableNo([3, 1, 2], ['a', 'b']));
  assert.notEqual(envTableNo([3, 1, 2], ['a', 'b']), envTableNo([3, 1, 2]));
});
test('読んだ構築は、使われ方が少なくても表の相手に入り、全体の数は変わらない', () => {
  const c = Array.from({ length: 10 }, (_, i) => ({ key: String(i), species: ['x'], weight: 10 - i }));
  const r = chooseTargets(c, new Map([['x', 9]]), ['x'], { total: 4, coverMax: 1, k: 5 }, [c[9]]);
  assert.deepEqual(r.chosen.map(x => [x.key, x.why]), [['9', 'seen'], ['0', 'weight'], ['1', 'weight'], ['2', 'weight']]);
});
