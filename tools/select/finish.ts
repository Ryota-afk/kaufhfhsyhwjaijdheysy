// 先回りの計算のまとめ：data/precomputed/ の表の一覧（index.json）と、パーティごとの相性の見積もり（<パーティ>/model.json）を作る。
// 4つの分担がそれぞれ表を保存した後に、1回だけ動かす（同じファイルを同時に書かないため）。
// 使い方：npx tsx tools/select/finish.ts [--root 保存先]
import { readFileSync, writeFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { fitPairModel, type TrainTable, type FitOptions } from '../../src/select/model.ts';
import { crossValidate, shouldAdopt } from '../../src/select/model-eval.ts';
import { partyKey } from '../../src/select/key.ts';
import { TABLE_FAINT } from '../../src/select/cell.ts';
import { monKeys } from '../../src/select/remap.ts';
import { loadCarry, usableStats } from './carry-lib.ts';

const toID = (s: string) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
// 当たり具合を測るのは、表が EVAL_MIN 個以上あり、前に測ったときから1割（最低10個）以上増えたとき。
// 時間は表の数に比例して延びる（手元で、表465個・FIT_OPTS で測るのに60分、式づくりに14分）ので、表が多いほど間をあける
const EVAL_MIN = 40;
// --no-eval：当たり具合を測らない（上限30〜60分の background.yml の回で使う）。測る必要があるときは式を作り直さず、前の式を残す（測って切り替えるのは meta.yml の回）
const NO_EVAL = process.argv.includes('--no-eval');
const evalStep = (last: number) => Math.max(10, Math.ceil(last * 0.1));
// 式に足す項（EV-6c、2026-12-19）：こちらの選び方そのものの強さ（row）と、相手の2匹の組の強さ（oppPair）。
// 表465個の交差検証で、今の式より1試合あたりの損失が0.5275 → 0.5248、465構築のうち400構築で当たりがよく、差は誤差の21倍。
// こちらの各ポケモン×相手の2匹の組（crossPair）も足すと0.5244で、ほぼ変わらず時間が1.6倍なので足さない
const FIT_OPTS: FitOptions = { row: true, oppPair: true };
const r4 = (x: number) => Math.round(x * 1e4) / 1e4;
const argRoot = process.argv.indexOf('--root');
const root = argRoot >= 0 ? process.argv[argRoot + 1] : 'data/precomputed';
const index: any[] = [];
if (existsSync(root)) {
  for (const party of readdirSync(root)) {
    const dir = `${root}/${party}`;
    if (!statSync(dir).isDirectory()) continue;
    const train: TrainTable[] = [];
    // 今のパーティの中身で作った表だけで相性を見積もる（パーティを直す前の表は使わない）
    const pf = `data/parties/${party}.json`;
    const saved = readdirSync(dir).filter(f => /^((m\d+|meta|env)-)?\d+\.json$/.test(f)).map(f => ({ f, s: JSON.parse(readFileSync(`${dir}/${f}`, 'utf8')) }));
    // パーティのファイルがないとき（確かめ用）は、いちばん新しい表のパーティの目印を使う
    const latest = [...saved].sort((a, b) => String(b.s.updatedAt).localeCompare(String(a.s.updatedAt)))[0];
    const pmons = existsSync(pf) ? JSON.parse(readFileSync(pf, 'utf8')).mons : null;
    const key = pmons ? partyKey(pmons) : latest?.s.partyKey ?? null;
    // パーティの一部を変えたときは、型が変わっていないポケモンだけの組の試合も使う（tools/select/carry-lib.ts。表のファイルは書き換えない）
    const keys = pmons ? monKeys(pmons) : [];
    const use = (f: string, s: any) => key ? usableStats(s, pmons ? loadCarry(dir, f) : null, key, keys) : null;
    const usable = new Map(saved.map(({ f, s }) => [f, s.games > 0 ? use(f, s) : null]));
    // 死に出しの選び方が今と違う表（2026-12-05 より前の、死に出しが無作為の表）は「古い作り方の表」として一覧に載せる（faint）。
    // 相性の見積もりは、今の作り方の表がそのパーティに1つでもあればそれだけで、なければ古い作り方の表で作る
    // （2026-12-05 利用者の承認「よろしい」。作り直しが止まって今の作り方の表が0になり、選出の画面が勝率50%の決め打ちになっていたため）
    const isNew = (s: any) => (s.ai?.faint ?? 'random') === TABLE_FAINT;
    const anyNew = saved.some(({ f, s }) => isNew(s) && usable.get(f));
    let carriedTables = 0;
    for (const { f, s } of saved) {
      index.push({ party, partyKey: s.partyKey, rank: s.team.rank, season: s.team.season, species: s.team.species, level: s.level, done: s.done, games: s.games, value: s.solution?.value ?? null, faint: s.ai?.faint ?? 'random', file: `${party}/${f}` });
      const u = usable.get(f);
      if (u && isNew(s) === anyNew) { train.push({ species: s.team.species, stats: { n: u.n, w: u.w } }); if (u.from !== 'same' || u.carried) carriedTables++; }
    }
    if (carriedTables) console.log(`${party}：パーティを変える前の試合を引き継いだ表 ${carriedTables}`);
    // 表が増えたら、表にない構築への当たり具合を測って記録し、前より悪ければ切り替えない（EV-6b。src/select/model-eval.ts）
    const repFile = `${dir}/model-report.json`;
    const rep = existsSync(repFile) ? JSON.parse(readFileSync(repFile, 'utf8')) : { note: '相性の式（model.json）の当たり具合の記録。表を5組に分け、1組を外して残りで式を作り、外した組の試合を当てさせた（交差検証）。loss は1試合あたりの対数損失（小さいほど当たる）。row は相手を見ない式、const はいつも同じ勝率。top3 は実際に一番勝った3匹の組が上位3つに入った相手の数', history: [] };
    const faint = anyNew ? TABLE_FAINT : 'random';
    const mine = rep.history.filter((h: any) => h.partyKey === key && h.faint === faint);
    const lastChecked = mine[mine.length - 1] ?? null, lastAdopted = [...mine].reverse().find((h: any) => h.adopted) ?? null;
    const oldModel = existsSync(`${dir}/model.json`) ? JSON.parse(readFileSync(`${dir}/model.json`, 'utf8')) : null;
    let keepOld = false;
    // 式の作り方（FIT_OPTS）を変えたときは、表が増えていなくても必ず測る
    const fitChanged = !!lastChecked && JSON.stringify(lastChecked.fit ?? {}) !== JSON.stringify(FIT_OPTS);
    const evalDue = train.length >= EVAL_MIN && (!lastChecked || fitChanged || train.length - lastChecked.tables >= evalStep(lastChecked.tables));
    if (evalDue && NO_EVAL && oldModel?.partyKey === key && (oldModel.faint ?? 'random') === faint) {
      console.log(`${party}：当たり具合を測る時期だが --no-eval なので、式は作り直さず前の式を残す（測って切り替えるのは meta.yml の回）`);
      continue;
    }
    if (evalDue && !NO_EVAL) {
      const t1 = Date.now();
      const ev = crossValidate(train, { folds: 5, seed: 1, fit: t => fitPairModel(t, FIT_OPTS) });
      const d = shouldAdopt(ev, lastAdopted);
      keepOld = !d.adopt && oldModel?.partyKey === key && (oldModel.faint ?? 'random') === faint;
      const { perTable: _per, ...evSaved } = ev;
      rep.history.push({ at: new Date().toISOString(), partyKey: key, faint, fit: FIT_OPTS, ...evSaved, adopted: d.adopt, reason: d.reason + (d.adopt || keepOld ? '' : '（前の式がこのパーティのものではないので、新しい式を使う）') });
      writeFileSync(repFile, JSON.stringify(rep, null, 1) + '\n');
      console.log(`${party}：当たり具合 表 ${ev.tables}、損失 式 ${ev.loss.model}／相手を見ない ${ev.loss.row}、一番勝った組が上位3に ${ev.top3.model}/${ev.top3.n}（相手を見ない ${ev.top3.row}）。${d.adopt ? '切り替える' : keepOld ? '切り替えない（前の式を使う）' : '新しい式を使う'}：${d.reason}（${((Date.now() - t1) / 1000).toFixed(0)}秒）`);
    } else if (evalDue) console.log(`${party}：--no-eval なので当たり具合は測らない（前の式がこのパーティのものではないので、新しい式を作る）`);
    else if (train.length >= EVAL_MIN) console.log(`${party}：当たり具合は測らない（前に測ったときから表の増えが ${train.length - (lastChecked?.tables ?? 0)} < ${evalStep(lastChecked?.tables ?? 0)}）`);
    if (keepOld) continue;
    const t0 = Date.now();
    const model = fitPairModel(train, FIT_OPTS);
    // 種族ごとの表の数（選出の画面で、表に出ていない種族・少ない種族を知らせるため。EV-6b）
    const counts: Record<string, number> = {};
    for (const t of train) for (const sp of new Set(t.species.map(toID))) counts[sp] = (counts[sp] ?? 0) + 1;
    writeFileSync(`${dir}/model.json`, JSON.stringify({ partyKey: key, faint: anyNew ? TABLE_FAINT : 'random', counts, ...model, W: round(model.W), V: round(model.V), b: Math.round(model.b * 1e4) / 1e4, ...(model.R ? { R: model.R.map(r4) } : {}), ...(model.Q ? { Q: Object.fromEntries(Object.entries(model.Q).map(([k, v]) => [k, r4(v)])) } : {}), ...(model.X ? { X: round(model.X) } : {}), fittedAt: new Date().toISOString() }));
    console.log(`${party}：表 ${train.length}（${anyNew ? '今の作り方' : '古い作り方'}）、試合 ${model.games}、相性の見積もりを作った（${((Date.now() - t0) / 1000).toFixed(1)}秒）`);
  }
  writeFileSync(`${root}/index.json`, JSON.stringify({ updatedAt: new Date().toISOString(), tables: index.sort((a, b) => a.rank - b.rank) }));
}
console.log(`表の一覧：${index.length}件`);
function round(M: Record<string, number[]>) { const o: Record<string, number[]> = {}; for (const [k, v] of Object.entries(M)) o[k] = v.map(x => Math.round(x * 1e4) / 1e4); return o; }
