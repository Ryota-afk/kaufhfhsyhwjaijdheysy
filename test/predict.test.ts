// 結果の予想（記録係の predict）：交代技（ボルトチェンジ）の交代先と、先手・後手で、どのポケモンがダメージを受けるかが変わること。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadShowdown, FORMAT } from '../tools/showdown/load.ts';
import { makeAnalyzer } from '../src/battle/analyze.ts';

const PS = loadShowdown();
const toID = (s: string) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const Analyzer = makeAnalyzer(PS, FORMAT, JSON.parse(readFileSync('data/priors/sets.json', 'utf8')), JSON.parse(readFileSync('data/seed/teams_m7.json', 'utf8')), JSON.parse(readFileSync('data/seed/selections_m7.json', 'utf8')));
const party = JSON.parse(readFileSync('test/fixtures/party-team2-screen.json', 'utf8'));
const setOf = (m: any) => ({ species: m.species, item: toID(m.item), ability: toID(m.ability), nature: m.nature, evs: m.evs, moves: m.moves.map(toID) });
const team = JSON.parse(readFileSync('data/seed/teams_m7.json', 'utf8')).find((t: any) => t.rank === 1);

// こちら：ヒートロトム（先発、ボルトチェンジ）・バサギリ・ガブリアス。相手：1位の構築のブリジュラス（りゅうせいぐん）
const ours = [party[4], party[5], party[2]].map(setOf);
const make = () => {
  const an = new Analyzer({ ours, ourLead: 0, oppSpecies: team.mons.map((m: any) => m.species), ourTeamJa: [] });
  an.start({ oppLead: 3 });
  return an;
};
const volt = ours[0].moves.indexOf('voltswitch');
const input = { ours: { kind: 'move' as const, slot: volt }, opp: { kind: 'move' as const, move: 'dracometeor' } };
const full = (an: any, k: number) => an.pos.sides[0].mons[k].hp;

test('交代技：先にボルトチェンジを打ったら、相手の攻撃は出てきたポケモン（決めた交代先）が受ける', () => {
  const an = make();
  for (const to of [1, 2]) {
    const p = an.predict(input, 24, { ourTo: to, first: 'us' })!;
    assert.equal(p.ourActive, to, `交代先 ${to}`);
    assert.equal(p.ourHps[0], full(an, 0), '下がったヒートロトムは無傷');
    assert.ok(p.ourHps[to] < full(an, to), `出てきたポケモン ${to} がダメージを受ける`);
    const other = 3 - to;
    assert.equal(p.ourHps[other], full(an, other), '控えのままのポケモンは無傷');
  }
});

test('交代技：後からボルトチェンジを打ったら、相手の攻撃は下がる前のポケモンが受け、出てきたポケモンは無傷', () => {
  const an = make();
  const p = an.predict(input, 24, { ourTo: 2, first: 'them' })!;
  assert.equal(p.ourActive, 2);
  assert.ok(p.ourHps[0] < full(an, 0), 'ヒートロトムがダメージを受ける');
  assert.equal(p.ourHps[2], full(an, 2), '出てきたガブリアスは無傷');
  assert.equal(p.ourHps[1], full(an, 1));
});

test('外れた：2026-11-29 の対戦のターン3（ミミッキュのじゃれつくが外れた）。外れたと入れると、ばけのかわの分だけの87%、ボーマンダは無傷', () => {
  const doc = JSON.parse(readFileSync('data/logs/b20261129060933.json', 'utf8'));
  const an = new Analyzer(doc.setup); an.start(doc.start);
  for (const st of doc.turns.slice(0, 3)) an.record(st.input);
  const t = doc.turns[3].input;
  const hit = an.predict({ ours: t.ours, opp: t.opp }, 24, { first: 'us' })!;
  const miss = an.predict({ ours: t.ours, opp: t.opp }, 24, { first: 'us', oppMissed: true })!;
  assert.equal(miss.oppHpPct, 87, 'ばけのかわが剥がれた分（1/8）だけ');
  assert.equal(miss.ourHps[0], an.pos.sides[0].mons[0].hp, 'ボーマンダは無傷');
  assert.ok(hit.oppHpPct < 87, `当たったときは、いのちのたまの反動で87%より下（${hit.oppHpPct}）`);
});

test('2026-11-29 の対戦（b20261129111425）：相手がメガシンカしてからをやぶる → 能力ランクが付く。ミミッキュのいのちのたまが見えたら、ほかの相手はいのちのたまを持てない', () => {
  const doc = JSON.parse(readFileSync('data/logs/b20261129111425.json', 'utf8'));
  const an: any = new Analyzer(doc.setup); an.start(doc.start);
  // 表示（上位4つ）ではなく、持ち物の確率そのもので見る（M-D でこだわりメガネ等が候補に入り、いのちのたまが上位4つから外れた。2026-12-02）
  const before = (i: number) => an.sets[i].marginal((c: any) => c.item).get('Life Orb') ?? 0;
  const others = [0, 1, 2, 3, 4].filter(i => before(i) > 0);
  assert.ok(others.length > 0, 'いのちのたまを持ちうる、ミミッキュ以外の相手がいる');
  doc.turns.slice(0, 3).forEach((st: any) => an.record(st.input));   // ターン2でミミッキュのいのちのたまが見える
  for (const i of others) assert.equal(before(i), 0, `${doc.setup.oppSpecies[i]} はいのちのたまを持てない`);
  doc.turns.slice(3, 7).forEach((st: any) => { if (st.replace) an.replace(st.replace); else an.record(st.input); });
  const s1 = an.pos.sides[1], m = s1.mons[s1.active];
  assert.equal(m.set.species, 'blastoise');
  assert.ok(m.mega, 'メガシンカした');
  assert.deepEqual(m.boosts, { atk: 2, def: -1, spa: 2, spd: -1, spe: 2 });
});

test('見えただけの相手の持ち物（おみとおし等。2026-12-02）：持ち物の手がかりになるが、食べる持ち物でも使い切ったことにはしない。「発動」なら使い切った', () => {
  const doc = JSON.parse(readFileSync('data/logs/b20261129111425.json', 'utf8'));
  // 入れる持ち物：そのターンの手がかりの後にも候補に残る、使い切る持ち物（のみ・ハーブ・きあいのタスキ等。記録係の consumable と同じ）のうち、いちばん確率の高いもの
  // （型の候補はシーズンの取り込みで変わるので、決め打ちにしない。2026-12-03、M-8 の取り込みで、オボンのみの型がこのターンの素早さの手がかりと合わなくなった）
  const ITEM = (() => {
    const an: any = new Analyzer(doc.setup); an.start(doc.start);
    an.record(doc.turns[0].input);
    const m = an.sets[doc.turns[0].input.after.oppActive].marginal((c: any) => c.item) as Map<string, number>;
    const use = (it: string) => { const d = PS.Dex.forFormat(FORMAT).items.get(it); return d.isBerry || ['focussash', 'whiteherb', 'mentalherb', 'powerherb', 'redcard', 'ejectbutton', 'ejectpack', 'weaknesspolicy', 'throatspray'].includes(d.id); };
    return [...m].filter(([it, p]) => p > 0 && use(it)).sort((a, b) => b[1] - a[1])[0]?.[0];
  })();
  assert.ok(ITEM, '候補に使い切る持ち物がない');
  const run = (field: 'oppItemSeen' | 'oppItem') => {
    const an: any = new Analyzer(doc.setup); an.start(doc.start);
    const t = { ...doc.turns[0].input, [field]: ITEM };
    an.record(t);
    const i = t.after.oppActive;
    return { p: an.sets[i].marginal((c: any) => c.item).get(ITEM) ?? 0, gone: !!an.itemGone[i], i };
  };
  const seen = run('oppItemSeen'), used = run('oppItem');
  assert.ok(seen.p > 0.99, `見えた持ち物の確率 ${seen.p}`);
  assert.equal(seen.gone, false, '見えただけでは使い切っていない');
  assert.equal(used.gone, true, '発動なら使い切った');
});
