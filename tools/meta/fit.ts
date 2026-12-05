// 強い構築を探す仕組み（docs/plan.md の MT-1）：相性の式を学び、確かめる。
// data/meta/games/*.txt の試合を、10試合に1試合を確かめ用、別の1試合を相性の数を選ぶ用に取り分け（行の順で決める）、残りで学ぶ。
// 相性の数（d）は --ds の中から、選ぶ用の試合でいちばん外れが小さいものにする（覚えすぎを避ける）。0（相性なし、先発の強さはあり）も候補に入れ、
// 相性が見つからないときに外れの大きい式を書かないようにする。
// 比べ：「型の強さだけ」（相性なし・先発なし）と「相性つき」の、確かめ用の試合でのブライアースコア。差は試合を引き直して95%の幅を出す。
// 完成条件（MT-1）：選んだ相性の数が1以上で、相性つきの方が外れが小さく、差の95%の幅が0より上。
// --write：全部の試合で相性つきを学び直して data/meta/model.json に書き、結果を data/meta/fit-report.json に書く。
// 使い方：npx tsx tools/meta/fit.ts [--write] [--ds 0,2,4,8] [--epochs 15] [--dir data/meta/games]
import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { fitMeta, parseGames, brierOf, type Game } from '../../src/meta/model.ts';

const arg = (k: string, dflt: string) => { const i = process.argv.indexOf('--' + k); return i >= 0 ? process.argv[i + 1] : dflt; };
const WRITE = process.argv.includes('--write'), DS = arg('ds', '0,2,4,8').split(',').map(Number), EPOCHS = Number(arg('epochs', '15'));
const DIR = arg('dir', 'data/meta/games');
const n = JSON.parse(readFileSync('data/meta/pool.json', 'utf8')).sets.length;
const files = existsSync(DIR) ? readdirSync(DIR).filter(f => f.endsWith('.txt')).sort() : [];
const games: Game[] = files.flatMap(f => parseGames(readFileSync(`${DIR}/${f}`, 'utf8')));
const test = games.filter((_, i) => i % 10 === 0), valid = games.filter((_, i) => i % 10 === 1), train = games.filter((_, i) => i % 10 > 1);
console.log(`試合 ${games.length}（学ぶ ${train.length}、確かめ ${test.length}）、型 ${n}`);
if (test.length < 100) { console.log('確かめ用の試合が少なすぎる'); process.exit(0); }

const t0 = Date.now();
const base = fitMeta(train, n, { d: 0, lead: false, epochs: EPOCHS });
const avg0 = (x: number[]) => x.reduce((a, b) => a + b, 0) / x.length;
const tried = DS.map(d => { const m = fitMeta(train, n, { d, epochs: EPOCHS }); return { d, m, valid: avg0(valid.map(g => brierOf(m, g))) }; });
tried.forEach(t => console.log(`相性の数 ${t.d}：選ぶ用の外れ ${t.valid.toFixed(4)}`));
const best = tried.reduce((a, b) => (b.valid < a.valid ? b : a));
const D = best.d, full = best.m;
const bB = test.map(g => brierOf(base, g)), bF = test.map(g => brierOf(full, g));
const avg = (x: number[]) => x.reduce((a, b) => a + b, 0) / x.length;
const diff = bB.map((x, i) => x - bF[i]);
let st = 7; const rnd = () => { st = (st * 16807) % 2147483647; return st / 2147483647; };
const bs: number[] = []; for (let k = 0; k < 2000; k++) { let s = 0; for (let i = 0; i < diff.length; i++) s += diff[Math.floor(rnd() * diff.length)]; bs.push(s / diff.length); }
bs.sort((a, b) => a - b);
const flat = avg(test.map(g => (0.5 - g.y) ** 2));
const report = { games: games.length, train: train.length, test: test.length, d: D, epochs: EPOCHS,
  brier: { always50: flat, strengthOnly: avg(bB), withMatchup: avg(bF) }, validByD: tried.map(t => ({ d: t.d, brier: t.valid })), gain: avg(diff), gainCI95: [bs[50], bs[1949]], passed: D > 0 && bs[50] > 0, seconds: (Date.now() - t0) / 1000, at: new Date().toISOString() };
console.log(JSON.stringify(report, null, 1));
if (WRITE) {
  const m = fitMeta(games, n, { d: D, epochs: EPOCHS });
  const r4 = (x: number) => Math.round(x * 1e4) / 1e4;
  writeFileSync('data/meta/model.json', JSON.stringify({ ...m, bias: r4(m.bias), s: m.s.map(r4), l: m.l.map(r4), u: m.u.map(r => r.map(r4)), v: m.v.map(r => r.map(r4)), games: games.length, fittedAt: new Date().toISOString() }));
  writeFileSync('data/meta/fit-report.json', JSON.stringify(report, null, 1));
  console.log('data/meta/model.json と fit-report.json に書いた');
}
