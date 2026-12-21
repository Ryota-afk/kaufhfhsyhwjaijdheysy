// パーティを変える前の選出の表から、型が変わっていないポケモンだけの組の試合を、引き継ぎのファイルに写す（1回だけ使う道具）。
// 1匹ずつの目印（mons）を持たない古い表のため。2026-12-21 から表に mons を残すので、それより後の変更では要らない（tools/select/carry-lib.ts がその場で写す）。
// 使い方：npx tsx tools/select/carry.ts --party <パーティの番号> --old <変える前のパーティのファイル> [--source <取り出した git の版>] [--root 保存先]
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from 'node:fs';
import { partyKey } from '../../src/select/key.ts';
import { monKeys, slotMap, remapStats, packCarry } from '../../src/select/remap.ts';
import { carryFile } from './carry-lib.ts';

const arg = (name: string, d: string) => { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : d; };
const root = arg('root', 'data/precomputed'), id = arg('party', ''), oldFile = arg('old', ''), source = arg('source', '');
if (!id || !oldFile) throw new Error('--party と --old が要る');
const party = JSON.parse(readFileSync(`data/parties/${id}.json`, 'utf8'));
const old = JSON.parse(readFileSync(oldFile, 'utf8'));
const from = partyKey(old.mons), to = partyKey(party.mons);
if (from === to) throw new Error('変える前と今のパーティが同じ');
const map = slotMap(monKeys(old.mons), monKeys(party.mons));
console.log(`前 ${from} → 今 ${to}、枠の対応 ${JSON.stringify(map)}（-1 は変えたポケモン）`);
const dir = `${root}/${id}`;
mkdirSync(`${dir}/carry`, { recursive: true });
let files = 0, games = 0, kept = 0, skipped = 0;
for (const f of readdirSync(dir).filter(f => /^((m\d+|meta|env)-)?\d+\.json$/.test(f))) {
  const s = JSON.parse(readFileSync(`${dir}/${f}`, 'utf8'));
  if (s.partyKey !== from || !(s.games > 0)) { skipped++; continue; }
  if (existsSync(carryFile(dir, f))) { skipped++; continue; }
  const r = remapStats(s, map);
  if (!r.rows.length) { skipped++; continue; }
  writeFileSync(carryFile(dir, f), JSON.stringify(packCarry(r, from, to, map, s.ai, source || undefined)));
  files++; games += s.games; kept += r.n.reduce((a, b) => a + b, 0);
}
console.log(`引き継ぎ ${files} 表、前の試合 ${games} のうち残した試合 ${kept}（${(kept / Math.max(1, games) * 100).toFixed(1)}%）、対象外 ${skipped} 表`);
