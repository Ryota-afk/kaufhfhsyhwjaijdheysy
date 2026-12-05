// 人の選び方の予測の、式の部品と強さの比べ（構築を1つずつ外して学び、外した構築の記事の選出で答え合わせ）。
// 使い方：npx tsx tools/select/human-cv.ts
import { readFileSync } from 'node:fs';
import { fitHuman, predictHuman, ruleTable, type HumanOpts } from '../../src/select/human.ts';
import { articleData, ctx } from './human-data.ts';

const teams = JSON.parse(readFileSync('data/seed/teams_m7.json', 'utf8'));
const sels = JSON.parse(readFileSync('data/seed/selections_m7.json', 'utf8'));
const { rows, rules } = articleData(teams, sels);
const groups = [...new Set(rows.map(r => r.group))];
console.log(`材料：基本 ${rows.filter(r => r.kind === 'base').length}件・条件つき ${rows.filter(r => r.kind === 'cond').length}件・1匹ごと ${rules.length}件、構築 ${groups.length}個`);

const variants: [string, HumanOpts][] = [
  ['種族だけ', { pair: false, matchup: false, rule: false }],
  ['＋タイプの相性', { pair: false, rule: false }],
  ['＋1匹ごとの出し分け', { pair: false, matchup: false }],
  ['＋両方', { pair: false }],
  ['＋両方＋種族どうし(L2=3)', { l2p: 3 }],
  ['＋両方＋種族どうし(L2=10)', { l2p: 10 }],
  ['＋両方 α強め(L2=3)', { pair: false, l2a: 3 }],
  ['＋両方 α弱め(L2=0.03)', { pair: false, l2a: 0.03 }],
];
const only = process.argv[2];
// 名前と設定（JSON）を直接渡すこともできる：npx tsx tools/select/human-cv.ts 名前 '{"l2a":10}'
if (process.argv[3]) variants.splice(0, variants.length, [only, JSON.parse(process.argv[3])]);
for (const [name, opts] of variants) {
  if (only && !name.includes(only)) continue;
  const t0 = Date.now();
  let llB = 0, nB = 0, llC = 0, nC = 0, ptB = 0, nPt = 0;
  for (const g of groups) {
    const tr = rows.filter(r => r.group !== g), te = rows.filter(r => r.group === g);
    const m = fitHuman(ctx, tr, ruleTable(ctx, rules.filter(r => r.group !== g)), opts);
    for (const r of te) {
      const p = predictHuman(ctx, m, r.team, r.mega, r.opp);
      const q = r.ok.reduce((a, k) => a + (p.trio.get(k) ?? 0), 0);
      const ll = Math.log(Math.max(q, 1e-6));
      if (r.kind === 'base') { llB += ll; nB++; if (r.ok.length === 1) { ptB += q; nPt++; } } else { llC += ll; nC++; }
    }
  }
  console.log(`${name}: 基本 平均対数 ${(llB / nB).toFixed(3)}・3匹とも決まった基本の正解の組 ${(100 * ptB / nPt).toFixed(1)}%（${nPt}件）・条件つき 平均対数 ${(llC / nC).toFixed(3)}（${nC}件）・${((Date.now() - t0) / 1000).toFixed(0)}秒`);
}
