import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickCalibration, calibrateRate, calibrateRows, calibrationKey } from '../src/search/calibrate.ts';

{
  const file = { depth: { a: 2.058, b: 0.119, adopted: true }, rollout: { a: 1.5, b: 0, adopted: false } };

  test('表示の勝率の補正：採用した方式だけ補正を使う', () => {
    assert.deepEqual(pickCalibration(file, undefined), { a: 2.058, b: 0.119, adopted: true });
    assert.equal(pickCalibration(file, 'rollout'), null);
    assert.equal(pickCalibration(null, undefined), null);
    assert.equal(pickCalibration({ depth: { a: -1, b: 0, adopted: true } }, undefined), null);
    assert.equal(calibrationKey('rollout'), 'rollout');
  });

  test('表示の勝率の補正：50%から離れる向きに広げ、順番を変えない', () => {
    const cal = pickCalibration(file, undefined);
    // 当てはめの値（30試合）：表示30%→16%、70%→87%
    assert.ok(Math.abs(calibrateRate(0.3, cal) - (0.164)) < 0.5 * 10 ** -2);
    assert.ok(Math.abs(calibrateRate(0.7, cal) - (0.866)) < 0.5 * 10 ** -2);
    const ps = [0, 0.05, 0.2, 0.45, 0.5, 0.55, 0.8, 0.95, 1];
    const qs = ps.map(p => calibrateRate(p, cal));
    for (let i = 1; i < qs.length; i++) assert.ok(qs[i] >= qs[i - 1]);
    assert.equal(calibrateRate(0.42, null), 0.42);
  });

  test('表示の勝率の補正：誤差は傾きで移すので、差が誤差より小さいかの判定がほぼ変わらない', () => {
    const cal = pickCalibration(file, undefined);
    const rows = [{ winRate: 0.6, se: 0.02, n: 500 }, { winRate: 0.58, se: 0.02, n: 500 }];
    const out = calibrateRows(rows, cal);
    const ratio = (r: typeof rows) => Math.abs(r[0].winRate - r[1].winRate) / Math.hypot(r[0].se, r[1].se);
    assert.ok(Math.abs(ratio(out) - (ratio(rows))) < 0.5 * 10 ** -1);
    assert.equal(out[0].n, 500);
    assert.equal(calibrateRows(rows, null), rows);
  });
}
