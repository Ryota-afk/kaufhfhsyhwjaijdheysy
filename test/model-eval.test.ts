import { test } from 'node:test';
import assert from 'node:assert/strict';
import { crossValidate, shouldAdopt } from '../src/select/model-eval.ts';
import { SIZE } from '../src/select/table.ts';
import { pickOf } from '../src/select/cell.ts';
import { fitPairModel } from '../src/select/model.ts';

// 作り物の表：相手に「つよい」がいると、こちらの0番を含む組が勝ちやすく、ほかの組は負けやすい
function fake(species: string[], seed: number) {
  let st = seed; const rnd = () => (st = (st * 1103515245 + 12345) % 2147483648) / 2147483648;
  const n = new Array(SIZE * SIZE).fill(0), w = new Array(SIZE * SIZE).fill(0);
  for (let k = 0; k < SIZE * SIZE; k++) {
    const a = pickOf(Math.floor(k / SIZE)), o = pickOf(k % SIZE);
    const strong = o.trio.some(j => species[j] === 'つよい');
    const p = strong ? (a.trio.includes(0) ? 0.8 : 0.3) : 0.5;
    n[k] = 1; w[k] = rnd() < p ? 1 : 0;
  }
  return { species, stats: { n, w } };
}

test('交差検証：相手の種族で勝率が変わる表では、相手を見ない式より当たる', () => {
  const names = ['つよい', 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
  const tables = Array.from({ length: 30 }, (_, i) => fake([0, 1, 2, 3, 4, 5].map(j => names[(i + j * 2) % names.length]), i + 1));
  const r = crossValidate(tables, { folds: 3, fit: t => fitPairModel(t, { epochs: 150 }) });
  assert.equal(r.tables, 30);
  assert.ok(r.loss.model < r.loss.row, `${r.loss.model} < ${r.loss.row}`);
  assert.equal(r.calib.reduce((a, c) => a + c.games, 0), r.games);
});

test('切り替えの判断', () => {
  const now = (m: number, row: number) => ({ loss: { model: m, row, const: 0.7 } }) as any;
  assert.equal(shouldAdopt(now(0.55, 0.63), null).adopt, true);
  assert.equal(shouldAdopt(now(0.64, 0.63), null).adopt, false);
  assert.equal(shouldAdopt(now(0.565, 0.63), { loss: { model: 0.55 } }).adopt, false);
  assert.equal(shouldAdopt(now(0.555, 0.63), { loss: { model: 0.55 } }).adopt, true);
});
