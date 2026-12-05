import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomTeam, legalPicks, type PoolSet } from '../src/meta/team.ts';
import { fitMeta, logit, winProb, parseGames, type MetaModel, type Game } from '../src/meta/model.ts';
import { pickOf } from '../src/select/cell.ts';

const pool: PoolSet[] = JSON.parse(readFileSync('data/meta/pool.json', 'utf8')).sets;
const toID = (s: string) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

test('でたらめな構築：同じ種族・同じ持ち物は1つまで、メガストーン持ちは指定の数', () => {
  let st = 9; const rand = () => { st = (st * 16807) % 2147483647; return st / 2147483647; };
  for (let k = 0; k < 300; k++) {
    const mc = k % 2 ? 1 : 2;
    const t = randomTeam(pool, rand, mc);
    assert.ok(t);
    assert.equal(t.length, 6);
    assert.equal(new Set(t.map(id => pool[id].num)).size, 6);
    const items = t.map(id => toID(pool[id].item)).filter(Boolean);
    assert.equal(new Set(items).size, items.length);
    assert.equal(t.filter(id => pool[id].mega).length, mc);
  }
});

test('選べる選出：メガストーン持ちがちょうど1匹の3匹だけ', () => {
  let st = 3; const rand = () => { st = (st * 16807) % 2147483647; return st / 2147483647; };
  const t = randomTeam(pool, rand, 2)!;
  const picks = legalPicks(pool, t);
  // 6匹のうちメガ2匹：メガ1匹＋ほか4匹から2匹 = 2×6 = 12通りの3匹、先発3通りで36
  assert.equal(picks.length, 36);
  for (const r of picks) assert.equal(pickOf(r).order.filter(i => pool[t[i]].mega).length, 1);
  const t1 = randomTeam(pool, rand, 1)!;
  assert.equal(legalPicks(pool, t1).length, 10 * 3); // メガ1匹を必ず入れる：ほか5匹から2匹 = 10通り
});

test('相性の式：A と B を入れ替えると勝つ確率が 1−p になる', () => {
  const m: MetaModel = { d: 2, n: 4, bias: 0.3, s: [0.1, -0.2, 0.3, 0], l: [0.05, 0, -0.1, 0.2], u: [[1, 0], [0, 1], [0.5, 0.5], [-1, 0]], v: [[0, 1], [1, 0], [0.2, -0.3], [0, -1]] };
  const a = [0, 1, 2], b = [3, 2, 1];
  assert.ok(Math.abs(winProb(m, a, b) + winProb(m, b, a) - 1) < 1e-12);
  assert.ok(Math.abs(logit(m, a, a)) < 1e-12);
});

test('相性の式を学ぶ：じゃんけんの相性（強さは同じ）を学べる', () => {
  // 型0 は型1 に、型1 は型2 に、型2 は型0 に強い（強さだけの式では表せない）。3匹とも同じ型の試合で作る
  let st = 11; const rand = () => { st = (st * 16807) % 2147483647; return st / 2147483647; };
  const beats = (x: number, y: number) => (x + 1) % 3 === y;
  const games: Game[] = [];
  for (let k = 0; k < 6000; k++) {
    const x = Math.floor(rand() * 3), y = Math.floor(rand() * 3);
    const p = x === y ? 0.5 : beats(x, y) ? 0.8 : 0.2;
    games.push({ a: [x, x, x], b: [y, y, y], y: rand() < p ? 1 : 0 });
  }
  const m = fitMeta(games, 3, { d: 2, epochs: 20 });
  assert.ok(winProb(m, [0, 0, 0], [1, 1, 1]) > 0.7);
  assert.ok(winProb(m, [1, 1, 1], [2, 2, 2]) > 0.7);
  assert.ok(winProb(m, [2, 2, 2], [0, 0, 0]) > 0.7);
});

test('試合の行を読む：形の違う行は捨てる', () => {
  const g = parseGames('1,2,3|4,5,6|1\n1,2|4,5,6|0\n\n7,8,9|1,2,3|0.5\n');
  assert.deepEqual(g, [{ a: [1, 2, 3], b: [4, 5, 6], y: 1 }, { a: [7, 8, 9], b: [1, 2, 3], y: 0.5 }]);
});
