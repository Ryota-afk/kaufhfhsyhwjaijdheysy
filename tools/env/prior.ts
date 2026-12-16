// 控えの予想に使う、種族の選出に入る割合を、今の環境から作る（docs/plan.md の EV-7。src/env/bench.ts）。
// 読むもの：data/env/state.json（今の環境）、data/meta/model.json（相性の式）、data/meta/pool.json（型）。
// 書くもの：data/env/prior.json。サイトの選出の画面と対戦中の控えの予想（src/infer/bench.ts の BenchModel）が、見つけた構築の割合の代わりに使う。
// 使い方：npx tsx tools/env/prior.ts [--top 300]
import { readFileSync, writeFileSync } from 'node:fs';
import { envSelectionRates, type EnvPrior } from '../../src/env/bench.ts';

const arg = (k: string, d: string) => { const i = process.argv.indexOf('--' + k); return i >= 0 ? process.argv[i + 1] : d; };
const TOP = Number(arg('top', '300'));
const st = JSON.parse(readFileSync('data/env/state.json', 'utf8'));
const model = JSON.parse(readFileSync('data/meta/model.json', 'utf8'));
const pool = JSON.parse(readFileSync('data/meta/pool.json', 'utf8')).sets;
const t0 = Date.now();
const r = envSelectionRates(model, pool, st.teams.map((t: any) => t.ids), st.teams.map((t: any) => t.now), TOP);
const out: EnvPrior = { date: st.date, teams: r.used, coverage: Math.round(r.coverage * 1e4) / 1e4, rates: r.rates, updatedAt: new Date().toISOString() };
writeFileSync('data/env/prior.json', JSON.stringify(out) + '\n');
console.log(`構築 ${r.used}（今の環境の ${(r.coverage * 100).toFixed(1)}%）、種族 ${Object.keys(r.rates).length}、${((Date.now() - t0) / 1000).toFixed(0)}秒`);
