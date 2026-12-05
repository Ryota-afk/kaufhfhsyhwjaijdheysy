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

import { pairValue, metaNash, bestResponse, valueVs, legalTeam } from '../src/meta/search.ts';
{
  // 型ごとの強さだけの式（相性なし）：強い型を集めた構築ほど値が大きい
  const n = pool.length;
  const m: MetaModel = { d: 0, n, bias: 0, s: pool.map((_, i) => ((i * 37) % 101) / 100 - 0.5), l: new Array(n).fill(0), u: [], v: [] };
  let st = 21; const rand = () => { st = (st * 16807) % 2147483647; return st / 2147483647; };
  const teams = Array.from({ length: 4 }, () => randomTeam(pool, rand)!);

  test('構築どうしの値：入れ替えると 1−値、選出の確率は合計1', () => {
    const a = pairValue(m, pool, teams[0], teams[1]), b = pairValue(m, pool, teams[1], teams[0]);
    assert.ok(Math.abs(a.value + b.value - 1) < 1e-6);
    assert.ok(Math.abs(a.row.reduce((x, y) => x + y, 0) - 1) < 1e-9);
    assert.equal(a.row.length, a.rows.length);
  });

  test('集まりの使われ方：合計1で、釣り合いの値は0.5（対称なゲーム）', () => {
    const N = metaNash(m, pool, teams);
    assert.ok(Math.abs(N.w.reduce((x, y) => x + y, 0) - 1) < 1e-9);
    assert.ok(Math.abs(N.value - 0.5) < 1e-6);
  });

  test('最善の応手：決まりを守り、出発点より値が下がらない', () => {
    const N = metaNash(m, pool, teams);
    const start = randomTeam(pool, rand)!;
    const v0 = valueVs(m, pool, start, teams, N.w);
    const br = bestResponse(m, pool, teams, N.w, rand, { start });
    assert.ok(legalTeam(pool, br.team));
    assert.ok(br.value >= v0 - 1e-9);
    assert.ok(br.value > 0.5);
  });
}

import { buildMetaPrior, applyMetaPrior, metaSetKey, META_MIX } from '../src/meta/prior.ts';
import { BenchModel } from '../src/infer/bench.ts';
{
  test('見つけた構築の型の割合：使われた型に寄り、型の重みの合計は変わらない（MT-4）', () => {
    const A = { w: 3, item: 'Leftovers', ability: 'X', nature: 'Calm', evs: {} as any, moves: ['a', 'b', 'c', 'd'] };
    const B = { w: 1, item: 'Life Orb', ability: 'X', nature: 'Calm', evs: {} as any, moves: ['a', 'b', 'c', 'e'] };
    const C = { w: 1, item: 'Choice Scarf', ability: 'X', nature: 'Calm', evs: {} as any, moves: ['a', 'b', 'c', 'f'] }; // 見つけた構築の型の候補にない型
    const priors = { species: { foo: { name: 'Foo', seedCount: 5, otherWeight: 0.3, seed: [A, B, C], generic: [] }, bar: { name: 'Bar', seedCount: 1, otherWeight: 0.5, seed: [A], generic: [] } } } as any;
    const mp = { teams: 1, sets: { foo: { [metaSetKey(A)]: 0, [metaSetKey(B)]: 0.7 } }, rates: {}, updatedAt: '' };
    const out = applyMetaPrior(priors, mp);
    const [a, b, c] = out.species.foo.seed.map((s: any) => s.w);
    // A と B の合計 4 は変えず、中の割合を 0.9×使われ方 ＋ 0.1×今の割合 にする：B = 0.9×1 ＋ 0.1×0.25
    assert.ok(Math.abs(a + b - 4) < 1e-9);
    assert.ok(Math.abs(b / 4 - (META_MIX * 1 + (1 - META_MIX) * 0.25)) < 1e-9);
    assert.equal(c, 1);
    assert.equal(out.species.foo.otherWeight, 0.3);
    assert.equal(out.species.bar, priors.species.bar); // 見つけた構築に出ない種族は今のまま
    assert.equal(applyMetaPrior(priors, null), priors);
  });

  test('見つけた構築の使われ方：型の使われ方は構築の使われ方の合計、選出に入る割合は0〜1で3匹分（MT-4）', () => {
    const n = pool.length;
    const m: MetaModel = { d: 0, n, bias: 0, s: pool.map((_, i) => ((i * 37) % 101) / 100 - 0.5), l: new Array(n).fill(0), u: [], v: [] };
    let st = 5; const rand = () => { st = (st * 16807) % 2147483647; return st / 2147483647; };
    const teams = [randomTeam(pool, rand)!, randomTeam(pool, rand)!];
    const mp = buildMetaPrior(m, pool, teams, [0.75, 0.25]);
    assert.equal(mp.teams, 2);
    const sid = (id: number) => pool[id].species.toLowerCase().replace(/[^a-z0-9]/g, '');
    for (const id of teams[0]) assert.ok(mp.sets[sid(id)][metaSetKey(pool[id])] >= 0.75 - 1e-4);
    // 同じ種族のほかの型の候補は、使われ方0で表に入る
    const other = pool.find(s => sid(s.id) === sid(teams[0][0]) && metaSetKey(s) !== metaSetKey(pool[teams[0][0]]));
    if (other && !teams[1].includes(other.id)) assert.equal(mp.sets[sid(teams[0][0])][metaSetKey(other)], 0);
    // 1つの構築の6匹の「選出に入る割合」の合計は3（種族が2つの構築で重なると平均されるので、重ならない構築で見る）
    const only0 = teams[0].filter(id => !teams[1].some(j => sid(j) === sid(id)));
    for (const id of only0) assert.ok(mp.rates[sid(id)] >= 0 && mp.rates[sid(id)] <= 1);
    if (only0.length === 6) assert.ok(Math.abs(teams[0].reduce((a, id) => a + mp.rates[sid(id)], 0) - 3) < 1e-3);
  });

  test('選出に入る割合：見つけた構築の割合を記事の割合の代わりに使う（MT-4）', () => {
    const plainBm = new BenchModel([], []);
    assert.equal(plainBm.speciesRate('Garchomp'), 0.5);
    const bm = new BenchModel([], [], undefined, { garchomp: 0.9 });
    assert.ok(Math.abs(bm.speciesRate('Garchomp') - 0.9) < 1e-12);
    // 対戦記録の数え（選出に入った確率の合計1、出会った1回）は、その上に1件分として足す：(0.9×1 ＋ 1) / 2
    const bm2 = new BenchModel([], [], { rates: { garchomp: [1, 1] }, teams: {} }, { garchomp: 0.9 });
    assert.ok(Math.abs(bm2.speciesRate('Garchomp') - 0.95) < 1e-12);
  });
}
