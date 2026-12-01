// Smogon の統計に新しい月があれば取り込む（利用者の決め事、2026-12-01：今の使用率を主に使う。毎月自動で取る）。
// 月の一覧の取得1回、新しい月があればそのファイル1回（tools/season/smogon.ts の fetchLatestSmogon）。
// 新しい月なら data/season/current.json の smogon を書き換えて「changed」と出す。型の候補の作り直し（tools/gen-priors.ts）は呼ぶ側で行う。
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fetchLatestSmogon } from './smogon.ts';

const ROOT = resolve(import.meta.dirname, '../..');
const curFile = resolve(ROOT, 'data/season/current.json');
const current = JSON.parse(readFileSync(curFile, 'utf8'));
const latest = await fetchLatestSmogon(resolve(ROOT, 'data/season/raw'));
const rel = latest.startsWith(ROOT) ? latest.slice(ROOT.length + 1) : latest;
if (rel === current.smogon) { console.log(`Smogon の統計は最新のまま：${rel}`); process.exit(0); }
writeFileSync(curFile, JSON.stringify({ ...current, smogon: rel }, null, 1) + '\n');
console.log(`changed：Smogon の統計を ${current.smogon} から ${rel} に替えた`);
