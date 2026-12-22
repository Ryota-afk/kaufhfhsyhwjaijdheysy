import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ExtraSets, tableGames, trimModel, scaleModel, compareOn } from '../src/meta/table-games.ts';
import { fitMeta, logit, type Game } from '../src/meta/model.ts';
import { pickOf } from '../src/select/cell.ts';
import { SIZE, emptyStats } from '../src/select/table.ts';

test('表の1マスの試合が、3匹（先発が先頭）どうしの試合になり、勝ちの数が合う', () => {
  const st = emptyStats(), r = 7, c = 41;
  st.n[r * SIZE + c] = 4; st.w[r * SIZE + c] = 2.5;
  const g = tableGames(st, [10, 11, 12, 13, 14, 15], [20, 21, 22, 23, 24, 25]);
  assert.equal(g.length, 4);
  assert.equal(g.reduce((a, x) => a + x.y, 0), 2.5);
  assert.deepEqual(g[0].a, pickOf(r).order.map(i => 10 + i));
  assert.deepEqual(g[0].b, pickOf(c).order.map(i => 20 + i));
});

test('一覧の外の型は同じ目印なら同じ番号、外しても一覧の型の見積もりは変わらない', () => {
  const ex = new ExtraSets(6);
  assert.deepEqual([ex.id('x'), ex.id('y'), ex.id('x'), ex.total], [6, 7, 6, 8]);
  let st = 5; const rnd = () => { st = (st * 16807) % 2147483647; return st / 2147483647; };
  const games: Game[] = Array.from({ length: 3000 }, () => ({ a: [6, 7, 0], b: [1 + Math.floor(rnd() * 2), 3, 4 + Math.floor(rnd() * 2)], y: 0 })).map(g => ({ ...g, y: rnd() < (g.b[0] === 1 ? 0.8 : 0.3) ? 1 : 0 }));
  const m = fitMeta(games, ex.total, { d: 2, epochs: 5 }), t = trimModel(m, 6);
  assert.equal(t.s.length, 6); assert.equal(t.u.length, 6); assert.equal(t.n, 6);
  assert.equal(logit(t, [0, 1, 2], [3, 4, 5]), logit(m, [0, 1, 2], [3, 4, 5]));
  // 表の試合で負けやすかった型1より、勝ちやすかった型2のほうが強いと学ぶ
  assert.ok(m.s[2] > m.s[1]);
});

test('縮めた式は勝ちやすさがちょうど c 倍、比べは当たる式のほうが損失が小さい', () => {
  const games: Game[] = Array.from({ length: 2000 }, (_, i) => ({ a: [0, 1, 2], b: [3, 4, 5], y: i % 10 < 8 ? 1 : 0 }));
  const m = fitMeta(games, 6, { d: 2, epochs: 3 }), h = scaleModel(m, 0.5);
  assert.ok(Math.abs(logit(h, [0, 1, 2], [3, 4, 5]) - 0.5 * logit(m, [0, 1, 2], [3, 4, 5])) < 1e-9);
  const flat = scaleModel(m, 0), c = compareOn(games, flat, m);
  assert.ok(c.lossB < c.lossA && c.diff + 2 * c.se < 0 && c.n === 2000);
});
