import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isotonicDecreasing, fitRankTable, rankShare, rankMae } from '../src/env/usage.ts';

test('単調回帰：増えない並びはそのまま、増えたところは重みつきの平均でまとめる', () => {
  assert.deepEqual(isotonicDecreasing([0.5, 0.3, 0.1]), [0.5, 0.3, 0.1]);
  assert.deepEqual(isotonicDecreasing([0.5, 0.2, 0.4, 0.1]).map(v => Number(v.toFixed(12))), [0.5, 0.3, 0.3, 0.1]);
  // 重み3と1：(0.2×3＋0.4×1)/4＝0.25
  const r = isotonicDecreasing([0.2, 0.4], [3, 1]);
  assert.ok(Math.abs(r[0] - 0.25) < 1e-12 && Math.abs(r[1] - 0.25) < 1e-12);
});

test('順位→割合の表：シーズンを構築の数で重みづけし、表より下の順位は最後の値', () => {
  // シーズンA：構築10個、1位が5個・2位が3個・3位が4個。シーズンB：構築30個、1位が15個・2位が9個・3位が3個
  const a = { teams: 10, species: 3, count: new Map([[1, 5], [2, 3], [3, 4]]) };
  const b = { teams: 30, species: 3, count: new Map([[1, 15], [2, 9], [3, 3]]) };
  const t = fitRankTable([a, b]);
  // 1位 20/40＝0.5、2位 12/40＝0.3、3位 7/40＝0.175
  assert.deepEqual(t.share.map(v => Number(v.toFixed(4))), [0.5, 0.3, 0.175]);
  assert.equal(rankShare(10, t), t.share[2]);
  // シーズンAだけの表：1位0.5、2位と3位は (0.3+0.4)/2＝0.35 にまとまる
  const ta = fitRankTable([a]);
  assert.deepEqual(ta.share.map(v => Number(v.toFixed(4))), [0.5, 0.35, 0.35]);
  // その表でシーズンBを見積もった外れ（順位1〜3）：|0.5−0.5|+|0.35−0.3|+|0.35−0.1| を3で割る
  assert.ok(Math.abs(rankMae(ta, b, 3) - (0 + 0.05 + 0.25) / 3) < 1e-12);
});
