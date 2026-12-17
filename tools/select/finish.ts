// 先回りの計算のまとめ：data/precomputed/ の表の一覧（index.json）と、パーティごとの相性の見積もり（<パーティ>/model.json）を作る。
// 4つの分担がそれぞれ表を保存した後に、1回だけ動かす（同じファイルを同時に書かないため）。
// 使い方：npx tsx tools/select/finish.ts [--root 保存先]
import { readFileSync, writeFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { fitPairModel, type TrainTable } from '../../src/select/model.ts';
import { crossValidate, shouldAdopt } from '../../src/select/model-eval.ts';
import { partyKey } from '../../src/select/key.ts';
import { TABLE_FAINT } from '../../src/select/cell.ts';

const toID = (s: string) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
// 当たり具合を測るのは、表が EVAL_MIN 個以上あり、前に測ったときから EVAL_STEP 個以上増えたとき（1回 約10分。表252個で）
const EVAL_MIN = 40, EVAL_STEP = 10;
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
    const key = existsSync(pf) ? partyKey(JSON.parse(readFileSync(pf, 'utf8')).mons) : latest?.s.partyKey ?? null;
    // 死に出しの選び方が今と違う表（2026-12-05 より前の、死に出しが無作為の表）は「古い作り方の表」として一覧に載せる（faint）。
    // 相性の見積もりは、今の作り方の表がそのパーティに1つでもあればそれだけで、なければ古い作り方の表で作る
    // （2026-12-05 利用者の承認「よろしい」。作り直しが止まって今の作り方の表が0になり、選出の画面が勝率50%の決め打ちになっていたため）
    const isNew = (s: any) => (s.ai?.faint ?? 'random') === TABLE_FAINT;
    const anyNew = saved.some(({ s }) => isNew(s) && s.games > 0 && s.partyKey === key);
    for (const { f, s } of saved) {
      index.push({ party, partyKey: s.partyKey, rank: s.team.rank, season: s.team.season, species: s.team.species, level: s.level, done: s.done, games: s.games, value: s.solution?.value ?? null, faint: s.ai?.faint ?? 'random', file: `${party}/${f}` });
      if (s.games > 0 && s.partyKey === key && isNew(s) === anyNew) train.push({ species: s.team.species, stats: { n: s.n, w: s.w } });
    }
    // 表が増えたら、表にない構築への当たり具合を測って記録し、前より悪ければ切り替えない（EV-6b。src/select/model-eval.ts）
    const repFile = `${dir}/model-report.json`;
    const rep = existsSync(repFile) ? JSON.parse(readFileSync(repFile, 'utf8')) : { note: '相性の式（model.json）の当たり具合の記録。表を5組に分け、1組を外して残りで式を作り、外した組の試合を当てさせた（交差検証）。loss は1試合あたりの対数損失（小さいほど当たる）。row は相手を見ない式、const はいつも同じ勝率。top3 は実際に一番勝った3匹の組が上位3つに入った相手の数', history: [] };
    const faint = anyNew ? TABLE_FAINT : 'random';
    const mine = rep.history.filter((h: any) => h.partyKey === key && h.faint === faint);
    const lastChecked = mine[mine.length - 1] ?? null, lastAdopted = [...mine].reverse().find((h: any) => h.adopted) ?? null;
    const oldModel = existsSync(`${dir}/model.json`) ? JSON.parse(readFileSync(`${dir}/model.json`, 'utf8')) : null;
    let keepOld = false;
    if (train.length >= EVAL_MIN && (!lastChecked || train.length - lastChecked.tables >= EVAL_STEP)) {
      const t1 = Date.now();
      const ev = crossValidate(train, { folds: 5, seed: 1 });
      const d = shouldAdopt(ev, lastAdopted);
      keepOld = !d.adopt && oldModel?.partyKey === key && (oldModel.faint ?? 'random') === faint;
      rep.history.push({ at: new Date().toISOString(), partyKey: key, faint, ...ev, adopted: d.adopt, reason: d.reason + (d.adopt || keepOld ? '' : '（前の式がこのパーティのものではないので、新しい式を使う）') });
      writeFileSync(repFile, JSON.stringify(rep, null, 1) + '\n');
      console.log(`${party}：当たり具合 表 ${ev.tables}、損失 式 ${ev.loss.model}／相手を見ない ${ev.loss.row}、一番勝った組が上位3に ${ev.top3.model}/${ev.top3.n}（相手を見ない ${ev.top3.row}）。${d.adopt ? '切り替える' : keepOld ? '切り替えない（前の式を使う）' : '新しい式を使う'}：${d.reason}（${((Date.now() - t1) / 1000).toFixed(0)}秒）`);
    } else if (train.length >= EVAL_MIN) console.log(`${party}：当たり具合は測らない（前に測ったときから表の増えが ${train.length - (lastChecked?.tables ?? 0)} < ${EVAL_STEP}）`);
    if (keepOld) continue;
    const t0 = Date.now();
    const model = fitPairModel(train);
    // 種族ごとの表の数（選出の画面で、表に出ていない種族・少ない種族を知らせるため。EV-6b）
    const counts: Record<string, number> = {};
    for (const t of train) for (const sp of new Set(t.species.map(toID))) counts[sp] = (counts[sp] ?? 0) + 1;
    writeFileSync(`${dir}/model.json`, JSON.stringify({ partyKey: key, faint: anyNew ? TABLE_FAINT : 'random', counts, ...model, W: round(model.W), V: round(model.V), b: Math.round(model.b * 1e4) / 1e4, fittedAt: new Date().toISOString() }));
    console.log(`${party}：表 ${train.length}（${anyNew ? '今の作り方' : '古い作り方'}）、試合 ${model.games}、相性の見積もりを作った（${((Date.now() - t0) / 1000).toFixed(1)}秒）`);
  }
  writeFileSync(`${root}/index.json`, JSON.stringify({ updatedAt: new Date().toISOString(), tables: index.sort((a, b) => a.rank - b.rank) }));
}
console.log(`表の一覧：${index.length}件`);
function round(M: Record<string, number[]>) { const o: Record<string, number[]> = {}; for (const [k, v] of Object.entries(M)) o[k] = v.map(x => Math.round(x * 1e4) / 1e4); return o; }
