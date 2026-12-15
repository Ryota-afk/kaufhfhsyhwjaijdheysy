import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isotonicDecreasing, fitRankTable, rankShare, rankMae } from '../src/env/usage.ts';

test('単調回帰：増えない並びはそのまま、増えたところは重みつきの平均でまとめる', () => {
  assert.deepEqual(isotonicDecreasing([0.5, 0.3, 0.1]), [0.5, 0.3, 0.1]);
  assert.deepEqual(isotonicDecreasing([0.5, 0.2, 0.4, 0.1]).map(v => Number(v.toFixed(12))), [0.5, 0.3, 0.3, 0.1]);
  // 重み3と1：(0.2×3＋0.4×1)/4＝0.25
  const r = isotonicDecreasing([0.2, 0.4], [3, 1]);
  assert.ok(Math.abs(r[0] - 0.25) < 1e-12 && Math.abs(r[1] - 0.25) < 1e-12);
});

test('順位→割合の表：シーズンを構築の数で重みづけし、表より下の順位は最後の値', () => {
  // シーズンA：構築10個、1位が5個・2位が3個・3位が4個。シーズンB：構築30個、1位が15個・2位が9個・3位が3個
  const a = { teams: 10, species: 3, count: new Map([[1, 5], [2, 3], [3, 4]]) };
  const b = { teams: 30, species: 3, count: new Map([[1, 15], [2, 9], [3, 3]]) };
  const t = fitRankTable([a, b]);
  // 1位 20/40＝0.5、2位 12/40＝0.3、3位 7/40＝0.175
  assert.deepEqual(t.share.map(v => Number(v.toFixed(4))), [0.5, 0.3, 0.175]);
  assert.equal(rankShare(10, t), t.share[2]);
  // シーズンAだけの表：1位0.5、2位と3位は (0.3+0.4)/2＝0.35 にまとまる
  const ta = fitRankTable([a]);
  assert.deepEqual(ta.share.map(v => Number(v.toFixed(4))), [0.5, 0.35, 0.35]);
  // その表でシーズンBを見積もった外れ（順位1〜3）：|0.5−0.5|+|0.35−0.3|+|0.35−0.1| を3で割る
  assert.ok(Math.abs(rankMae(ta, b, 3) - (0 + 0.05 + 0.25) / 3) < 1e-12);
});

import { readFileSync } from 'node:fs';
import { indexPool, assemble, teamFromTeammates, teamKey } from '../src/env/teams.ts';
import { legalTeam } from '../src/meta/search.ts';

const envPool = JSON.parse(readFileSync('data/meta/pool.json', 'utf8')).sets;
const envIx = indexPool(envPool);
const tid = (s: string) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
// メガストーンを持たない型だけの種族（図鑑の番号と持ち物はすべて違うものを選ぶ。キュウコンとアローラのキュウコンは同じ番号）
const plainSp = (() => { const out: string[] = [], items = new Set<string>(), nums = new Set<number>(); for (const [k, l] of envIx.bySpecies) { if (l.some((s: any) => s.mega) || items.has(tid(l[0].item)) || nums.has(l[0].num)) continue; items.add(tid(l[0].item)); nums.add(l[0].num); out.push(k); } return out; })();

test('構築の当てはめ：同じ持ち物の型を先に選び、決まり（種族・持ち物は1つまで、メガ1〜2匹）を満たす', () => {
  // メガストーンを持つ型がある種族を1つ選び、その持ち物を指定する
  const mega = envPool.find((s: any) => s.mega);
  const others = plainSp.slice(0, 5);
  const ids = assemble(envIx, [{ species: mega.species, item: mega.item }, ...others.map(species => ({ species }))]);
  assert.ok(ids);
  assert.equal(ids![0], mega.id);
  assert.ok(legalTeam(envPool, ids!));
  // 同じ種族が2匹いると作れない
  assert.equal(assemble(envIx, [mega.species, mega.species, ...others.slice(0, 4)].map(species => ({ species }))), null);
  // 型の一覧にない種族がいると作れない
  assert.equal(assemble(envIx, ['notapokemon', ...others].map(species => ({ species }))), null);
});

test('「一緒に使われる」から作る構築：決まりを満たし、最初の1匹の仲間が入りやすい', () => {
  const sp = [...envIx.bySpecies.keys()];
  const megaSp = [...new Set(envPool.filter((s: any) => s.mega).map((s: any) => tid(s.species)))] as string[];
  // 割合はメガを持てる1種族だけ高く、その仲間は決まった5種族
  const lead = megaSp[0];
  const friends = plainSp.filter(k => k !== lead).slice(0, 5);
  const share = new Map(sp.map(k => [k, k === lead ? 100 : 0.001]));
  const mates = new Map([[lead, friends]]);
  let st = 7; const rand = () => { st = (st * 16807) % 2147483647; return st / 2147483647; };
  const ids = teamFromTeammates(envIx, share, mates, rand);
  assert.ok(ids);
  assert.ok(legalTeam(envPool, ids!));
  assert.deepEqual(new Set(ids!.map(id => tid(envPool[id].species))), new Set([lead, ...friends]));
  assert.equal(teamKey([3, 1, 2]), '1,2,3');
});

import { replicatorStep, tilt, marginals } from '../src/env/dynamics.ts';

test('環境を回す：勝つ構築が増え、次にそれに勝つ構築が増える（じゃんけんの作り物）', () => {
  // 構築0は1に、1は2に、2は0に、勝率0.7で勝つ
  const n = 3, V = new Float64Array(9);
  const beats = [[0, 1], [1, 2], [2, 0]];
  for (let i = 0; i < 3; i++) V[i * 3 + i] = 0.5;
  for (const [a, b] of beats) { V[a * 3 + b] = 0.7; V[b * 3 + a] = 0.3; }
  // 最初は構築1が多い → 1に勝つ0が増える
  let x: Float64Array = Float64Array.from([0.2, 0.6, 0.2]);
  const hist: number[][] = [];
  for (let t = 0; t < 60; t++) { hist.push([...x]); x = replicatorStep(V, n, x, 3); }
  assert.ok(hist[5][0] > hist[0][0], '構築1に勝つ構築0が増える');
  // 構築0がいちばん多くなった後、0に勝つ構築2が増えて、いちばん多くなる
  const top = hist.map(h => h.indexOf(Math.max(...h)));
  const first0 = top.indexOf(0);
  assert.ok(first0 >= 0);
  assert.ok(top.slice(first0).includes(2), '構築0の次に、0に勝つ構築2がいちばん多くなる');
  // η＝0 なら動かない
  assert.deepEqual([...replicatorStep(V, n, Float64Array.from([0.2, 0.6, 0.2]), 0)], [0.2, 0.6, 0.2]);
});

test('現実に寄せる：構築の使われ方の種族の割合が、目標の割合に合う', () => {
  // 種族4つ、構築（2匹ずつの作り物）4つ
  const teamSp = [[0, 1], [0, 2], [1, 3], [2, 3]];
  const p0 = [0.25, 0.25, 0.25, 0.25];
  // 目標：種族0が0.8、1が0.5、2が0.5、3が0.2（合計2＝1構築2匹）
  const u = [0.8, 0.5, 0.5, 0.2];
  const x = tilt(p0, teamSp, u, { sweeps: 2000 });
  const m = marginals(x, teamSp, 4);
  for (let s = 0; s < 4; s++) assert.ok(Math.abs(m[s] - u[s]) < 0.01, `種族${s}：${m[s]} と ${u[s]}`);
  assert.ok(Math.abs(x.reduce((a, b) => a + b, 0) - 1) < 1e-9);
});

import { boostUsage, checkSighting, isRecent, MON_RANK, TEAM_RANK, SIGHT_DAYS } from '../src/env/sightings.ts';

test('手で入れた流行り：1匹は20位、構築は50位の割合まで上げ、上げるのは14日だけ。形の確かめ', () => {
  const table = { share: Array.from({ length: 60 }, (_, i) => 0.5 / (i + 1)) };
  const u = new Map([['a', 0.3], ['b', 0.001]]);
  const mon = { id: 's1', date: '2026-12-10', kind: 'mon' as const, mons: [{ species: 'B' }] };
  const team = { id: 's2', date: '2026-12-10', kind: 'team' as const, mons: ['A', 'C', 'D', 'E', 'F', 'G'].map(species => ({ species })) };
  const old = { id: 's3', date: '2026-11-20', kind: 'mon' as const, mons: [{ species: 'H' }] };
  const changed = boostUsage(u, [mon, team, old], table, '2026-12-15');
  assert.equal(u.get('b'), table.share[MON_RANK - 1]);   // 1匹：20位の割合へ
  assert.equal(u.get('c'), table.share[TEAM_RANK - 1]);  // 構築：50位の割合へ
  assert.equal(u.get('a'), 0.3);                          // もう高い種族は変えない
  assert.equal(u.has('h'), false);                        // 25日前のものは使わない
  assert.deepEqual(changed.get('b'), [0.001, table.share[MON_RANK - 1]]);
  assert.equal(isRecent({ ...mon, date: '2026-12-02' }, '2026-12-15'), SIGHT_DAYS > 13);
  assert.equal(checkSighting(mon), null);
  assert.equal(checkSighting(team), null);
  assert.match(checkSighting({ ...team, mons: team.mons.slice(0, 5) })!, /6匹/);
  assert.match(checkSighting({ ...mon, mons: [{ species: 'B' }, { species: 'B' }] })!, /1匹だけ/);
  assert.match(checkSighting({ ...team, mons: [...team.mons.slice(0, 5), { species: 'A' }] })!, /同じポケモン/);
});

test('流行りのポケモン1匹から作る構築：1匹目は必ずそのポケモンで、持ち物が合う型を選ぶ', () => {
  const sp = [...envIx.bySpecies.keys()];
  // 型が2つ以上あり、持ち物が違う種族を選ぶ
  const [first, sets] = [...envIx.bySpecies].find(([, l]) => l.length >= 2 && tid(l[0].item) !== tid(l[1].item))!;
  const want = sets[1];
  const share = new Map(sp.map(k => [k, 1]));
  let st = 11; const rand = () => { st = (st * 16807) % 2147483647; return st / 2147483647; };
  for (let k = 0; k < 5; k++) {
    const ids = teamFromTeammates(envIx, share, new Map(), rand, undefined, { species: first, item: want.item, moves: want.moves });
    assert.ok(ids);
    assert.ok(legalTeam(envPool, ids!));
    assert.equal(ids![0], want.id);
  }
  // 型の一覧にないポケモンなら作らない
  assert.equal(teamFromTeammates(envIx, share, new Map(), rand, undefined, { species: 'notapokemon' }), null);
});

import { nameDict, findSpecies, teamFromText } from '../src/env/sns.ts';

test('投稿の文字から6匹を読む：長い名前を先に当て、ひらがな・メガ・別名も読む。6匹ちょうどのときだけ構築', () => {
  const jp = { ninetales: 'キュウコン', ninetalesalola: 'アローラキュウコン', garchomp: 'ガブリアス', primarina: 'アシレーヌ', heatran: 'ヒードラン', salamence: 'ボーマンダ', rillaboom: 'ゴリランダー', latios: 'ラティオス' };
  const d = nameDict(Object.keys(jp), jp, { ninetalesalola: ['キュウコン（アローラのすがた）'] });
  assert.deepEqual(findSpecies('アローラキュウコンとキュウコン', d), ['ninetalesalola', 'ninetales']);
  assert.deepEqual(findSpecies('メガボーマンダ入りです がぶりあす', d), ['salamence', 'garchomp']);
  assert.deepEqual(teamFromText('構築：ガブリアス／アシレーヌ／ヒードラン／ボーマンダ／ゴリランダー／ラティオス', d), ['garchomp', 'primarina', 'heatran', 'salamence', 'rillaboom', 'latios']);
  // 同じポケモンが2回出ても1匹
  assert.equal(teamFromText('ガブリアス ガブリアス アシレーヌ ヒードラン ボーマンダ ゴリランダー', d), null);
  // 7匹は使わない
  assert.equal(teamFromText('ガブリアス アシレーヌ ヒードラン ボーマンダ ゴリランダー ラティオス キュウコン', d), null);
});
