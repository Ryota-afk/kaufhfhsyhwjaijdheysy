import { test } from 'node:test';
import assert from 'node:assert/strict';
import { remapIllusion, oppActiveTrail } from '../src/battle/illusion.ts';

const turn = (oppActive: number, opp: any, extra: any = {}) => ({ input: { ours: { kind: 'move', slot: 0 }, opp, after: { ourActive: 0, ourHp: 100, ourStatus: '', oppActive, oppHpPct: 50, oppStatus: '' }, ...extra } });

test('イリュージョン：化けていたポケモンが場に出たときから今までだけ、ゾロアークの番号に書き換える', () => {
  // 相手：先発0 → 1に交代（実はゾロアーク＝5）→ 技 → 技
  const doc: any = { start: { oppLead: 0 }, turns: [
    turn(0, { kind: 'move', move: 'tackle' }),
    turn(1, { kind: 'switch', to: 1 }),
    turn(1, { kind: 'move', move: 'nightdaze' }, { oppItems: { 1: 'Focus Sash' } }),
    turn(1, { kind: 'move', move: 'uturn' }),
  ] };
  assert.deepEqual(oppActiveTrail(doc), [0, 0, 1, 1, 1]);
  const n = remapIllusion(doc, 1, 5);
  assert.equal(n, 3);
  assert.equal(doc.turns[0].input.after.oppActive, 0);
  assert.equal(doc.turns[1].input.opp.to, 5);
  assert.deepEqual(doc.turns.slice(1).map((t: any) => t.input.after.oppActive), [5, 5, 5]);
  assert.deepEqual(doc.turns[2].input.oppItems, { 5: 'Focus Sash' });
  assert.equal(doc.start.oppLead, 0);
});

test('イリュージョン：先発から化けていたときは、先発の番号も書き換える。今の場のポケモンが違えばエラー', () => {
  const doc: any = { start: { oppLead: 2 }, turns: [turn(2, { kind: 'move', move: 'tackle' }), turn(2, { kind: 'move', move: 'nightdaze' })] };
  remapIllusion(doc, 2, 4);
  assert.equal(doc.start.oppLead, 4);
  assert.deepEqual(doc.turns.map((t: any) => t.input.after.oppActive), [4, 4]);
  // 死に出しで出てきたポケモンが化けていたときは、その死に出しから
  const doc2: any = { start: { oppLead: 0 }, turns: [turn(0, { kind: 'move', move: 'tackle' }), { replace: { oppTo: 2 } }, turn(2, { kind: 'move', move: 'nightdaze' })] };
  remapIllusion(doc2, 2, 4);
  assert.equal(doc2.start.oppLead, 0);
  assert.equal(doc2.turns[1].replace.oppTo, 4);
  assert.equal(doc2.turns[2].input.after.oppActive, 4);
  assert.throws(() => remapIllusion({ start: { oppLead: 0 }, turns: [] } as any, 1, 5));
});

test('イリュージョン：本物が場にいる間に、同じ姿のゾロアークへ交代したときは、その交代から書き換える', () => {
  const doc: any = { start: { oppLead: 1 }, turns: [
    turn(1, { kind: 'move', move: 'playrough' }, { oppItems: { 1: 'Life Orb' } }),
    turn(1, { kind: 'switch', to: 1 }),
    turn(1, { kind: 'move', move: 'bittermalice' }),
  ] };
  remapIllusion(doc, 1, 5);
  assert.equal(doc.start.oppLead, 1);
  assert.equal(doc.turns[0].input.after.oppActive, 1);
  assert.deepEqual(doc.turns[0].input.oppItems, { 1: 'Life Orb' });
  assert.equal(doc.turns[1].input.opp.to, 5);
  assert.deepEqual(doc.turns.slice(1).map((t: any) => t.input.after.oppActive), [5, 5]);
});

test('イリュージョン：同じ名前への交代で区切られた前の区間も、ゾロアークと本物を交互に書き換える（2026-12-02 M-D の確かめ 種7）', () => {
  // 相手：先発0 → 2に交代（実はゾロアーク＝1。シャドーボール）→ 2に交代（本物）→ 技 → 2に交代（またゾロアーク）→ はがれる
  const doc: any = { start: { oppLead: 0 }, turns: [
    turn(0, { kind: 'move', move: 'tackle' }),
    turn(2, { kind: 'switch', to: 2 }),
    turn(2, { kind: 'move', move: 'shadowball' }),
    turn(2, { kind: 'switch', to: 2 }),
    turn(2, { kind: 'move', move: 'icepunch' }),
    turn(2, { kind: 'switch', to: 2 }),
  ] };
  remapIllusion(doc, 2, 1);
  assert.deepEqual(doc.turns.map((t: any) => t.input.after.oppActive), [0, 1, 1, 2, 2, 1]);
  assert.deepEqual(doc.turns.map((t: any) => t.input.opp.kind === 'switch' ? t.input.opp.to : '-'), ['-', 1, '-', 2, '-', 1]);
  assert.equal(doc.start.oppLead, 0);
  // ほかのポケモンをはさんだら、そこから前は書き換えない
  const doc2: any = { start: { oppLead: 2 }, turns: [turn(2, { kind: 'move', move: 'shadowball' }), turn(3, { kind: 'switch', to: 3 }), turn(2, { kind: 'switch', to: 2 })] };
  remapIllusion(doc2, 2, 1);
  assert.equal(doc2.start.oppLead, 2);
  assert.deepEqual(doc2.turns.map((t: any) => t.input.after.oppActive), [2, 3, 1]);
});
