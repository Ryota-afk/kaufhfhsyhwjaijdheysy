// OS-4b の実験（tools/select/hidden-compare.ts が試合を打ち、tools/select/hidden-analyze.ts がまとめる）の条件。
// 組：パーティ2つ × M-8 の上位構築2つ ＝ 4組。表は、お互いにメガストーン持ちがちょうど1匹の選出だけ。1マス16試合。
// 6匹の型は最初の回に <DIR>/config.json に写して、その後はそれを使う（実験の途中でパーティを直しても、試合が混ざらないように）。
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { allowedRows } from '../../src/select/table.ts';
import { plainSet } from '../../src/select/key.ts';

export const DIR = process.env.OS4B_DIR ?? 'data/experiments/os4b';
// 実験の条件（変えると、打った試合と混ざるので変えない）
export const EXP = {
  parties: ['p202611270338021706', 'p202612040410175419'],   // 攻めパ、M-Dお試しパ（「よく使う」の印つき。どちらも持ち物が英語名で入っている）
  ranks: [1, 4],                                              // M-8 の1位と4位（2位は1位と同じ6匹）
  games: 16, iters: 100,
};
export interface Pair { p: number; party: string; rank: number; ours: any[]; theirs: any[]; rows: number[]; cols: number[] }
/** dex：Showdown の図鑑（メガストーンかどうかを見る） */
export function pairs(dex: any): Pair[] {
  const cfg = `${DIR}/config.json`;
  let base: { party: string; rank: number; ours: any[]; theirs: any[] }[];
  if (existsSync(cfg)) base = JSON.parse(readFileSync(cfg, 'utf8')).pairs;
  else {
    const teamsM8 = JSON.parse(readFileSync('data/seed/teams_m8.json', 'utf8'));
    base = [];
    for (const party of EXP.parties) for (const rank of EXP.ranks) base.push({
      party, rank,
      ours: JSON.parse(readFileSync(`data/parties/${party}.json`, 'utf8')).mons.map(plainSet),
      theirs: teamsM8.find((t: any) => t.rank === rank).mons.map(plainSet),
    });
    mkdirSync(DIR, { recursive: true });
    writeFileSync(cfg, JSON.stringify({ exp: EXP, pairs: base }, null, 1) + '\n');
  }
  const isMega = (item: string) => !!dex.items.get(item ?? '').megaStone;
  return base.map((b, p) => ({ p, ...b, rows: allowedRows(i => isMega(b.ours[i]?.item))!, cols: allowedRows(i => isMega(b.theirs[i]?.item))! }));
}
