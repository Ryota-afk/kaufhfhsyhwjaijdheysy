import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadShowdown, FORMAT } from '../tools/showdown/load.ts';
import { makeRunner } from '../src/engine/runner.ts';
import { makeCloner } from '../src/engine/clone.ts';
import { top3 } from '../src/search/mcts.ts';
import { searchRollout, canonical, damageScore, policyChoice } from '../src/search/rollout.ts';
import type { Position } from '../src/engine/position.ts';

const PS = loadShowdown();
const Runner = makeRunner(PS, FORMAT);
const clone = makeCloner(PS.Dex.forFormat(FORMAT), PS.Pokemon);
const party = JSON.parse(readFileSync('test/fixtures/party-team2-screen.json', 'utf8'));
const toID = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const set = (m: any) => ({ species: m.species, item: toID(m.item), ability: toID(m.ability), nature: m.nature, evs: m.evs, moves: m.moves.map(toID) });
const mkRand = (s0: number) => { let s = s0; return () => { s = (s * 16807) % 2147483647; return s / 2147483647; }; };

test('最後まで読む探索：倒せば勝ちの場面で、倒せる技を選び、勝率が高い', () => {
  const lucario = party.find((m: any) => m.species === 'Lucario');
  const kingambit = { species: 'Kingambit', item: 'leftovers', ability: 'supremeoverlord', nature: 'Adamant', evs: { hp: 32, atk: 32, def: 0, spa: 0, spd: 2, spe: 0 }, moves: ['kowtowcleave', 'suckerpunch', 'ironhead', 'swordsdance'] };
  const pos: Position = { sides: [
    { mons: [{ set: set(lucario), hp: 147, status: '' }, { set: set(party[0]), hp: 0, status: '' }, { set: set(party[2]), hp: 0, status: '' }], active: 0 },
    { mons: [{ set: kingambit, hp: 60, status: '' }, { set: { ...kingambit, species: 'Gyarados', ability: 'intimidate', moves: ['waterfall'] }, hp: 0, status: '' }, { set: { ...kingambit, species: 'Clefable', ability: 'magicguard', moves: ['moonblast'] }, hp: 0, status: '' }], active: 0 },
  ] };
  const root = new Runner(pos, 1).battle;
  const r = searchRollout([root], clone, { timeMs: 60000, maxIters: 600, rand: mkRand(3) });
  const t = top3(r.ours);
  assert.ok(['move 1', 'move 2'].includes(t[0].choice), JSON.stringify(t));
  assert.ok(t[0].winRate > 0.8, JSON.stringify(t));
  assert.equal(r.cappedRate, 0);
});

test('最後まで読む探索：相手の控えの並びが違う仮の盤面でも、相手の手はポケモンの名前でそろう', () => {
  const ours = party.slice(0, 3).map((m: any) => ({ set: set(m), hp: 999, status: '' as const }));
  const foe = party.slice(3, 6).map((m: any) => ({ set: set(m), hp: 999, status: '' as const }));
  // 2つ目の盤面は、相手の控えの並びを入れ替えたもの
  const p1: Position = { sides: [{ mons: ours, active: 0 }, { mons: foe, active: 0 }] };
  const p2: Position = { sides: [{ mons: ours, active: 0 }, { mons: [foe[0], foe[2], foe[1]], active: 0 }] };
  const roots = [new Runner(p1, 1).battle, new Runner(p2, 2).battle];
  const r = searchRollout(roots, clone, { timeMs: 60000, maxIters: 400, rand: mkRand(5) });
  assert.deepEqual(r.perRoot, [200, 200]);
  const sw = r.theirs.filter(x => x.choice.startsWith('switch'));
  const names = new Set([foe[1], foe[2]].map(m => 'switch ' + toID(m.set.species)));
  assert.deepEqual(new Set(sw.map(x => x.choice)), names, JSON.stringify(r.theirs));
  // 相手の技は技の名前で数える
  for (const x of r.theirs.filter(x => x.choice.startsWith('move'))) assert.ok(foe[0].set.moves.includes(x.choice.split(' ')[1]), x.choice);
  // 根元の回数の合計は探索の回数と一致し、勝率は0〜1
  assert.equal(r.ours.reduce((a, x) => a + x.n, 0), 400);
  for (const x of [...r.ours, ...r.theirs]) assert.ok(x.w >= 0 && x.w <= x.n);
  // 型によらない名前：選び方の文字列からの変換
  assert.equal(canonical(roots[1], 1, 'switch 2'), 'switch ' + toID(foe[2].set.species));
  assert.equal(canonical(roots[1], 1, 'move 1'), 'move ' + foe[0].set.moves[0]);
});

test('最後まで読む探索：同じ種なら同じ答え。乱数を引き直すので、同じ盤面でも勝ち負けが分かれる', () => {
  const pos: Position = { sides: [
    { mons: party.slice(0, 3).map((m: any) => ({ set: set(m), hp: 999, status: '' })), active: 0 },
    { mons: party.slice(3, 6).map((m: any) => ({ set: set(m), hp: 999, status: '' })), active: 0 },
  ] };
  const a = searchRollout([new Runner(pos, 1).battle], clone, { timeMs: 60000, maxIters: 150, rand: mkRand(7) });
  const b = searchRollout([new Runner(pos, 1).battle], clone, { timeMs: 60000, maxIters: 150, rand: mkRand(7) });
  assert.deepEqual(a.ours, b.ours);
  // 1つの盤面だけでも、根元の手ごとの勝率が0か1に張りつかない（乱数が毎回同じなら、同じ手の組の結果は同じになりやすい）
  const tot = a.ours.reduce((s, x) => s + x.w, 0) / 150;
  assert.ok(tot > 0.02 && tot < 0.98, String(tot));
  assert.ok(a.avgTurns > 1);
});

test('最後まで打つ間の手：一番ダメージの大きい技を選ぶ。効かない技は0', () => {
  const lucario = party.find((m: any) => m.species === 'Lucario');
  const kingambit = { species: 'Kingambit', item: 'leftovers', ability: 'supremeoverlord', nature: 'Adamant', evs: { hp: 32, atk: 32, def: 0, spa: 0, spd: 2, spe: 0 }, moves: ['kowtowcleave', 'suckerpunch', 'ironhead', 'swordsdance'] };
  const pos: Position = { sides: [
    { mons: [{ set: set(lucario), hp: 999, status: '' }, { set: set(party[0]), hp: 999, status: '' }, { set: set(party[2]), hp: 999, status: '' }], active: 0 },
    { mons: [{ set: kingambit, hp: 999, status: '' }, { set: { ...kingambit, species: 'Gyarados', ability: 'intimidate', moves: ['waterfall'] }, hp: 999, status: '' }, { set: { ...kingambit, species: 'Clefable', ability: 'magicguard', moves: ['moonblast'] }, hp: 999, status: '' }], active: 0 },
  ] };
  const b = new Runner(pos, 1).battle;
  const me = b.sides[0].active[0], foe = b.sides[1].active[0];
  const scores = me.moveSlots.map((m: any) => [m.id, damageScore(b, me, foe, m.id)]);
  const best = scores.reduce((x: any, y: any) => y[1] > x[1] ? y : x);
  const choice = policyChoice(b, 0, mkRand(1), 0);
  const k = Number(choice.split(' ')[1]);
  assert.equal(me.moveSlots[k - 1].id, best[0], JSON.stringify(scores) + choice);
  // 格闘技はドドゲザン（あく・はがね）によく効く
  assert.ok(best[1] > 0.3, JSON.stringify(scores));
  // 変化技は0
  assert.equal(damageScore(b, foe, me, 'swordsdance'), 0);
});
