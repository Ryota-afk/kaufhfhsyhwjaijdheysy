import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fitPairModel, predictCell } from '../src/select/model.ts';
import { SIZE } from '../src/select/table.ts';
import { pickOf } from '../src/select/cell.ts';

// 作り物の表：相手の3匹にpa と pbが両方いると、こちらの勝率が下がる（1匹ずつでは変わらない）
function fake(species: string[]) {
  const n = new Array(SIZE * SIZE).fill(0), w = new Array(SIZE * SIZE).fill(0);
  for (let k = 0; k < SIZE * SIZE; k++) {
    const o = pickOf(k % SIZE).trio.map(j => species[j]);
    const p = o.includes('pa') && o.includes('pb') ? 0.3 : 0.6;
    n[k] = 20; w[k] = Math.round(20 * p);
  }
  return { species, stats: { n, w } };
}

test('相手の2匹の組の項：2匹がそろったときだけ勝率が下がる表を、組の項で当てる', () => {
  const tables = [['pa', 'pb', 'a', 'b', 'c', 'd'], ['pa', 'e', 'f', 'g', 'h', 'i'], ['pb', 'j', 'k', 'l', 'm', 'n'], ['pa', 'pb', 'o', 'p', 'q', 'r'], ['a', 'e', 'j', 'o', 'f', 'k']].map(fake);
  const base = fitPairModel(tables, { epochs: 300 }), pair = fitPairModel(tables, { epochs: 300, oppPair: true });
  // 表にない6匹で、pa・pb・x の組（列）と、pa・x・y の組を比べる
  const sp = ['pa', 'pb', 'x', 'y', 'z', 'w'];
  const colBoth = [...Array(SIZE).keys()].find(c => { const t = pickOf(c).trio; return t.includes(0) && t.includes(1); })!;
  const colOne = [...Array(SIZE).keys()].find(c => { const t = pickOf(c).trio; return t.includes(0) && !t.includes(1); })!;
  const both = predictCell(pair, sp, colBoth), one = predictCell(pair, sp, colOne);
  assert.ok(both < 0.4 && one > 0.5, `組あり ${both.toFixed(3)}、1匹 ${one.toFixed(3)}`);
  // 組の項がない式では、2匹そろったときの下がり方を十分に表せない
  const bothBase = predictCell(base, sp, colBoth);
  assert.ok(Math.abs(bothBase - 0.3) > Math.abs(both - 0.3), `組の項なし ${bothBase.toFixed(3)}、あり ${both.toFixed(3)}`);
  // 表にない組は0として扱う（式の Q に無い）
  assert.equal(pair.Q!['x+y'], undefined);
});

test('足す項がないときは、R・Q・X を持たない', () => {
  const m = fitPairModel([fake(['pa', 'pb', 'a', 'b', 'c', 'd'])], { epochs: 5 });
  assert.equal(m.R, undefined); assert.equal(m.Q, undefined); assert.equal(m.X, undefined);
  const r = fitPairModel([fake(['pa', 'pb', 'a', 'b', 'c', 'd'])], { epochs: 5, row: true, oppPair: true });
  assert.equal(r.R!.length, SIZE); assert.ok(typeof r.Q!['pa+pb'] === 'number');
});
