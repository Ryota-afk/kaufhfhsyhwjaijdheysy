// 環境を回す予想が、現実の順位の動きを当てるかの確かめ（docs/plan.md EV-5）。
// 過去の日 t の順位から、構築の使われ方を現実に寄せて作り（tilt）、η の速さで7歩（7日）回し、
// 7日後の種族の割合を予想する。予想と、7日後の実際の順位から見積もった割合の外れを、η ごとに比べる。
// η＝0（回さない＝今の割合が続く）より外れが小さい η があれば、その η を使う。なければ回さない。
// 日ごとの順位：championsbattledata.com の種族ごとの毎日の記録（/api/pokemon/<id>?format=Singles&season=…&days=31）。
//   取ったものは作業用の置き場（.cache/env/daily/）にだけ置く。種族は、そのシーズンの最終順位の上位 --top（既定150）。
// 使い方：npx tsx tools/env/backtest.ts [--seasons M8,M9] [--top 150] [--ahead 7]
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { fetchRankings } from './battledata.ts';
import { loadEnv } from './common.ts';
import { computeV } from './vmatrix.ts';
import { rankShare } from '../../src/env/usage.ts';
import { tilt, replicatorStep, marginals, shareMae } from '../../src/env/dynamics.ts';

const arg = (k: string, d: string) => { const i = process.argv.indexOf('--' + k); return i >= 0 ? process.argv[i + 1] : d; };
const SEASONS = arg('seasons', 'M8,M9').split(','), TOP = Number(arg('top', '150')), AHEAD = Number(arg('ahead', '7'));
const ETAS = [0, 0.05, 0.1, 0.2, 0.5, 1, 2, 4, 8];
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** シーズンの種族ごとの毎日の順位：日付（YYYY-MM-DD）→ 種族 id → 順位 */
async function dailyRanks(season: string): Promise<Map<string, Map<string, number>>> {
  const file = `.cache/env/daily/${season}.json`;
  let raw: Record<string, Record<string, number>> = {};
  if (existsSync(file)) raw = JSON.parse(readFileSync(file, 'utf8'));
  else {
    const ranks = await fetchRankings(season);
    for (const r of ranks.slice(0, TOP)) {
      const res = await fetch(`https://championsbattledata.com/api/pokemon/${r.showdownId}?format=Singles&season=${season}&days=31`);
      if (res.ok) {
        const d: any = await res.json();
        for (const e of d.dailyBattleSummary ?? []) {
          const pos = Object.values<any>(e.summary?.top ?? {})[0]?.position;
          if (!pos) continue;
          const [dd, mm, yy] = String(e.date).split('_');
          ((raw[`${yy}-${mm}-${dd}`] ??= {}))[r.showdownId] = Number(pos);
        }
      }
      await sleep(300);
    }
    mkdirSync('.cache/env/daily', { recursive: true });
    writeFileSync(file, JSON.stringify(raw));
  }
  return new Map(Object.entries(raw).map(([d, m]) => [d, new Map(Object.entries(m))]));
}

async function main() {
  const env = loadEnv();
  const n = env.teams.length, S = env.species.length;
  console.log(`構築 ${n}、種族 ${S}`);
  const V = await computeV(env.teams.map(t => t.ids), { log: true });
  const rows: any[] = [];
  const perEta = ETAS.map(() => [] as number[]);
  const rawErr: number[] = [];
  for (const season of SEASONS) {
    const days = await dailyRanks(season);
    const dates = [...days.keys()].sort();
    // 割合の並び（種族の番号順）。順位の分からない種族は、表の最後の値（いちばん小さい割合）
    const shareOf = (d: string) => {
      const u = new Float64Array(S).fill(rankShare(1e9, env.rankTable));
      for (const [id, pos] of days.get(d)!) { const s = env.spIndex.get(id); if (s !== undefined) u[s] = rankShare(pos, env.rankTable); }
      return u;
    };
    for (let k = 0; k + AHEAD < dates.length; k++) {
      const d0 = dates[k], d1 = dates[k + AHEAD];
      const u0 = shareOf(d0), u1 = shareOf(d1);
      // 外れを測る種族：7日後の上位50（順位が分かるもの）
      const idx = [...days.get(d1)!].filter(([id, p]) => p <= 50 && env.spIndex.has(id)).map(([id]) => env.spIndex.get(id)!);
      const x0 = tilt(env.p0, env.teamSp, u0);
      const errs = ETAS.map(eta => {
        let x = x0;
        for (let t = 0; t < AHEAD; t++) x = replicatorStep(V, n, x, eta);
        return shareMae(marginals(x, env.teamSp, S), u1, idx);
      });
      const raw = shareMae(u0, u1, idx);
      errs.forEach((e, i) => perEta[i].push(e));
      rawErr.push(raw);
      rows.push({ season, from: d0, to: d1, raw: Number(raw.toFixed(4)), byEta: errs.map(e => Number(e.toFixed(4))) });
      console.log(`${season} ${d0}→${d1}：そのまま ${raw.toFixed(4)}、η別 ${errs.map(e => e.toFixed(4)).join(' ')}`);
    }
  }
  const mean = (a: number[]) => a.reduce((x, y) => x + y, 0) / Math.max(1, a.length);
  // η＝0（寄せただけ）との差の平均と、日ごとの差のばらつきから出した95%の幅（日は重なるので、幅は狭めに出る）
  const summary = ETAS.map((eta, i) => {
    const diff = perEta[i].map((e, k) => e - perEta[0][k]);
    const m = mean(diff), sd = Math.sqrt(mean(diff.map(v => (v - m) ** 2)));
    const half = 1.96 * sd / Math.sqrt(Math.max(1, diff.length));
    return { eta, mae: Number(mean(perEta[i]).toFixed(5)), diffVsEta0: Number(m.toFixed(5)), ci95: [Number((m - half).toFixed(5)), Number((m + half).toFixed(5))] };
  });
  const best = summary.reduce((a, b) => (b.mae < a.mae ? b : a));
  const adopt = best.eta > 0 && best.ci95[1] < 0 ? best.eta : 0;
  const out = {
    note: '過去の日 t の順位から現実に寄せた使われ方を、η の速さで7日回して、7日後の種族の割合（上位50）を当てた外れ。raw は t の割合をそのまま使ったとき。diffVsEta0 が負で、95%の幅の上が0より下のときだけ η を使う（日は重なるので幅は狭めに出る）',
    at: new Date().toISOString(), seasons: SEASONS, ahead: AHEAD, teams: n, points: rows.length,
    rawMae: Number(mean(rawErr).toFixed(5)), summary, adoptEta: adopt, rows,
  };
  mkdirSync('data/env', { recursive: true });
  writeFileSync('data/env/backtest.json', JSON.stringify(out, null, 1) + '\n');
  console.log(JSON.stringify({ rawMae: out.rawMae, summary, adoptEta: adopt }, null, 1));
}

main().catch(e => { console.error(e); process.exit(1); });
