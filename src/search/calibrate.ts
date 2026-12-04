// 表示する勝率の補正（2026-12-04）。
// 探索の勝率（読み合いの値）は50%に寄りすぎる（AIどうしの30試合で、表示30%の手は実際14〜19%、表示70%の手は実際79〜87%）。
// そこで p' = 1/(1+exp(-(a*logit(p)+b))) で直す（プラット補正）。順番は変わらない（a>0 のとき単調に増える）。
// 補正の値は data/learn/calibration.json に探索の方式ごとに置き、adopted が true のときだけ画面で使う。
// adopted の基準：試合単位の交差検証で、外れの大きさ（ブライアースコア）の改善の95%の幅が0より上。

export interface Calibration { a: number; b: number; adopted: boolean }
export interface CalibrationFile { [mode: string]: Calibration & Record<string, unknown> }

const clamp = (p: number) => Math.min(0.999, Math.max(0.001, p));
const logit = (p: number) => Math.log(p / (1 - p));
const sigmoid = (z: number) => 1 / (1 + Math.exp(-z));

/** 探索の方式の名前（calibration.json の見出し）。今の探索は 'depth'、最後まで読む探索は 'rollout' */
export const calibrationKey = (mode?: string) => (mode === 'rollout' ? 'rollout' : 'depth');

/** 使える補正を選ぶ。ないとき・採用していないとき・値がおかしいときは null（補正しない） */
export function pickCalibration(file: unknown, mode?: string): Calibration | null {
  const c = (file as CalibrationFile | null | undefined)?.[calibrationKey(mode)];
  if (!c || c.adopted !== true || !(Number.isFinite(c.a) && c.a > 0) || !Number.isFinite(c.b)) return null;
  return { a: c.a, b: c.b, adopted: true };
}

/** 勝率1つを補正する */
export function calibrateRate(p: number, cal: Calibration | null): number {
  return cal ? sigmoid(cal.a * logit(clamp(p)) + cal.b) : p;
}

/**
 * 上位の手（勝率と誤差）を補正する。誤差は変換の傾きをかけて移す（差が誤差より小さいかの判定が補正の前後で変わらないように）。
 * 傾き：dp'/dp = a * p'(1-p') / (p(1-p))
 */
export function calibrateRows<T extends { winRate: number; se: number }>(rows: T[], cal: Calibration | null): T[] {
  if (!cal) return rows;
  return rows.map(r => {
    const p = clamp(r.winRate), q = calibrateRate(p, cal);
    return { ...r, winRate: q, se: r.se * cal.a * q * (1 - q) / (p * (1 - p)) };
  });
}
