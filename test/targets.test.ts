import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chooseTargets } from '../src/env/targets.ts';

const C = (key: string, species: string[], weight: number) => ({ key, species, weight });

test('表の相手：多い順のあとに、表の足りない種族を含む構築を足す', () => {
  const cands = [C('a', ['x', 'y'], 0.5), C('b', ['x', 'z'], 0.3), C('c', ['r', 's'], 0.01), C('d', ['r', 'x'], 0.02), C('e', ['q'], 0.001)];
  // 合計3、うち表の足りない種族のために最大2。r・s は表が0、x は十分（k=1）
  const r = chooseTargets(cands, new Map([['x', 5], ['y', 1], ['z', 1]]), ['x', 'y', 'z', 'r', 's', 't'], { total: 3, coverMax: 2, k: 1 });
  assert.deepEqual(r.chosen.map(c => [c.key, c.why]), [['a', 'weight'], ['c', 'cover'], ['b', 'weight']]);
  // c で r と s が1つずつ埋まり、d は足しても増える種族がないので選ばれず、残りは多い順（b）で埋める
  assert.equal(r.coverAfter.r, 1); assert.equal(r.coverAfter.s, 1);
  assert.deepEqual(r.short, []);
  assert.deepEqual(r.uncovered, ['t']);
});

test('表の相手：足りない分が同じなら使われ方の多い構築、すでに表がある構築は数え直さない', () => {
  const cands = [C('a', ['x'], 0.9), C('b', ['r'], 0.1), C('c', ['r'], 0.2), C('t', ['r'], 0.5)];
  const r = chooseTargets(cands, new Map([['r', 1]]), ['r'], { total: 3, coverMax: 2, k: 3, tabled: new Set(['t']) });
  // t はもう表があるので足す候補にしない。r の足りない分は c（0.2）→ b（0.1）の順
  assert.deepEqual(r.chosen.map(c => c.key), ['a', 'c', 'b']);
  assert.equal(r.coverAfter.r, 3);
});
