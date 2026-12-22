import { test } from 'node:test';
import assert from 'node:assert/strict';
import { slotMap, remapStats, addStats, packCarry, unpackCarry, monKeys } from '../src/select/remap.ts';
import { pickOf, indexOf } from '../src/select/cell.ts';
import { SIZE, emptyStats } from '../src/select/table.ts';

const mon = (species: string, item = '') => ({ species, item, ability: '', nature: '', evs: {}, moves: [] });

test('同じ型の枠を見つけ、変えた枠は -1 にする（並びが変わっても）', () => {
  const old = monKeys([mon('A'), mon('B'), mon('C'), mon('D'), mon('E'), mon('F')]);
  const neu = monKeys([mon('A'), mon('X'), mon('C'), mon('F'), mon('E'), mon('D')]);
  assert.deepEqual(slotMap(old, neu), [0, -1, 2, 5, 4, 3]);
  // 持ち物だけ変えても別の型
  assert.equal(slotMap(monKeys([mon('A', 'a')]), monKeys([mon('A', 'b')]))[0], -1);
});

test('変えたポケモンを含まない行だけを、新しい行の番号に写す', () => {
  const st = emptyStats();
  for (let r = 0; r < SIZE; r++) for (let c = 0; c < SIZE; c++) { st.n[r * SIZE + c] = 2; st.w[r * SIZE + c] = (r + c) % 3; }
  const map = [0, -1, 2, 5, 4, 3];
  const out = remapStats(st, map);
  // 枠1を含まない組は 5匹から3匹＝10組×先発3＝30行
  assert.equal(out.rows.length, 30);
  for (let r = 0; r < SIZE; r++) {
    const { trio, lead } = pickOf(r);
    if (trio.includes(1)) continue;
    const nr = indexOf(trio.map(i => map[i]), map[lead]);
    for (let c = 0; c < SIZE; c++) { assert.equal(out.n[nr * SIZE + c], 2); assert.equal(out.w[nr * SIZE + c], (r + c) % 3); }
  }
  // 新しい枠1（変えたポケモン）を含む行は0
  for (let r = 0; r < SIZE; r++) if (pickOf(r).trio.includes(1)) assert.equal(out.n.slice(r * SIZE, r * SIZE + SIZE).reduce((a, b) => a + b), 0);
  // 試合の合計は 30行×60列×2
  assert.equal(out.n.reduce((a, b) => a + b), 30 * SIZE * 2);
});

test('引き継ぎの形に詰めて戻すと同じ、足すと合計になる', () => {
  const st = emptyStats();
  st.n[5 * SIZE + 7] = 3; st.w[5 * SIZE + 7] = 1.5;
  const out = remapStats(st, [0, 1, 2, 3, 4, 5]);
  const back = unpackCarry(packCarry(out, 'a', 'b', [0, 1, 2, 3, 4, 5], {}));
  assert.deepEqual(back.n, out.n); assert.deepEqual(back.w, out.w);
  const sum = addStats(back, back);
  assert.equal(sum.n[5 * SIZE + 7], 6); assert.equal(sum.w[5 * SIZE + 7], 3);
});

import { usableStats } from '../tools/select/carry-lib.ts';
test('使える試合：目印のある前の表は写し、引き継ぎは1回だけ足す', () => {
  const keysOld = monKeys([mon('A'), mon('B'), mon('C'), mon('D'), mon('E'), mon('F')]);
  const keysNew = monKeys([mon('A'), mon('X'), mon('C'), mon('D'), mon('E'), mon('F')]);
  const st = emptyStats(); st.n.fill(1); st.w.fill(1);
  const ai = { iters: 100, n0: 1, faint: 'search', play: 'hidden' };
  const oldTable = { partyKey: 'old', mons: keysOld, ai, ...st };
  const u = usableStats(oldTable, null, 'new', keysNew, ai)!;
  assert.equal(u.from, 'mons'); assert.equal(u.n.reduce((a, b) => a + b), 30 * SIZE);
  // AI の設定が違えば使わない
  assert.equal(usableStats(oldTable, null, 'new', keysNew, { ...ai, n0: 4 }), null);
  // 引き継ぎのファイル：前の表（目印なし）なら引き継ぎだけ、今の表には1回だけ足す
  const carry = packCarry(remapStats(st, slotMap(keysOld, keysNew)), 'old', 'new', [], ai);
  assert.equal(usableStats({ partyKey: 'old', ai, ...st }, carry, 'new', keysNew, ai)!.from, 'carry');
  const cur = { partyKey: 'new', ai, ...emptyStats() }; cur.n[0] = 1;
  const added = usableStats(cur, carry, 'new', keysNew, ai)!;
  assert.equal(added.n.reduce((a, b) => a + b), 30 * SIZE + 1);
  assert.equal(usableStats({ ...cur, carried: ['old'] }, carry, 'new', keysNew, ai)!.n.reduce((a, b) => a + b), 1);
});

import { alignOrder, permuteCols } from '../src/select/remap.ts';
test('相手の並びが違う表は、列を並べ替えて同じ相手の選び方にそろえる', () => {
  const oldSp = ['A', 'B', 'C', 'D', 'E', 'F'], newSp = ['A', 'F', 'D', 'B', 'E', 'C'];
  const order = alignOrder(oldSp, newSp)!;
  assert.deepEqual(order.map(i => oldSp[i]), newSp);
  assert.equal(alignOrder(oldSp, ['A', 'B', 'C', 'D', 'E', 'X']), null);
  const st = emptyStats(); for (let k = 0; k < SIZE * SIZE; k++) { st.n[k] = k + 1; st.w[k] = k / 2; }
  const out = permuteCols(st, order);
  const label = (sp: string[], c: number) => { const p = pickOf(c); return p.trio.map(i => sp[i]).sort().join('') + '/' + sp[p.lead]; };
  const oldAt = new Map([...Array(SIZE).keys()].map(c => [label(oldSp, c), c]));
  for (let c = 0; c < SIZE; c++) { assert.equal(out.n[7 * SIZE + c], st.n[7 * SIZE + oldAt.get(label(newSp, c))!]); assert.equal(out.w[7 * SIZE + c], st.w[7 * SIZE + oldAt.get(label(newSp, c))!]); }
});
