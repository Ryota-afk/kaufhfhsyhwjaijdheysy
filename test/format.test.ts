// M-D への対応（2026-12-02）：形式の切り替え、検査、名前の表、型の候補
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadShowdown, FORMAT } from '../tools/showdown/load.ts';
import { LEGACY_FORMAT } from '../src/format.ts';

const PS = loadShowdown();
const season = JSON.parse(readFileSync('data/season/current.json', 'utf8'));
const ja = JSON.parse(readFileSync('data/names/ja.json', 'utf8'));
const priors = JSON.parse(readFileSync('data/priors/sets.json', 'utf8'));
const toID = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const IVS = { hp: 31, atk: 31, def: 31, spa: 31, spd: 31, spe: 31 };
const fixture = JSON.parse(readFileSync('test/fixtures/md-team.json', 'utf8'));
// M-D で増えたポケモンと、M-C で禁止だった持ち物を持つチーム
const team = fixture.mons.map((m: any) => ({ name: '', level: 50, ivs: IVS, ...m }));

test('形式：data/season/current.json の format を使う（今は M-D）', () => {
  assert.equal(FORMAT, season.format);
  assert.equal(FORMAT, 'gen9championsbssregmd');
  assert.ok(PS.Dex.formats.get(FORMAT).exists);
});
test('検査：M-D では、新しいポケモン（ヒードラン・メガストーン等）とこだわりハチマキ等のチームが通り、M-C では通らない', () => {
  assert.equal(PS.TeamValidator.get(FORMAT).validateTeam(team), null);
  const legacy = PS.TeamValidator.get(LEGACY_FORMAT).validateTeam(team) ?? [];
  assert.ok(legacy.length > 0);
  assert.ok(legacy.some((p: string) => p.includes('Choice Band')), legacy.join(' / '));
});
test('名前の表：M-D で増えたポケモン・メガシンカの姿・持ち物に日本語名がある', () => {
  for (const id of ['heatran', 'heatranmega', 'latias', 'latiasmega', 'latios', 'latiosmega', 'dondozo', 'tatsugiri', 'tatsugiricurlymega', 'regieleki', 'regidrago', 'flamigo', 'grafaiai', 'porygonz', 'greninjabond'])
    assert.ok(ja.species[id], id);
  for (const id of ['heatranite', 'latiasite', 'latiosite', 'tatsugirinite', 'choiceband', 'choicespecs', 'assaultvest', 'weaknesspolicy', 'flameorb', 'toxicorb'])
    assert.ok(ja.items[id], id);
});
test('型の候補：M-D で増えた種族に候補があり、技の候補を絞ってある（カクレオン以外）。M-C で禁止だった持ち物が候補に入る', () => {
  const NEW = ['grumpig', 'flygon', 'zangoose', 'seviper', 'regirock', 'regice', 'registeel', 'latias', 'latios', 'porygonz', 'heatran', 'regigigas', 'cryogonal', 'cobalion', 'terrakion', 'virizion', 'greninjabond', 'regieleki', 'regidrago', 'grafaiai', 'flamigo', 'dondozo', 'tatsugiri'];
  for (const id of NEW) {
    const e = priors.species[id];
    assert.ok(e, id);
    for (const g of e.generic) assert.ok(g.pool.length <= 12 && g.pool.length >= 4, `${id} ${g.role} ${g.pool.length}`);
  }
  // メガシンカできる新しい種族は、メガストーンが候補に入る
  for (const [id, stone] of [['heatran', 'Heatranite'], ['latias', 'Latiasite'], ['latios', 'Latiosite'], ['tatsugiri', 'Tatsugirinite']])
    assert.ok(priors.species[id].generic.some((g: any) => g.items.some((x: any) => x.item === stone)), `${id} ${stone}`);
  const withBand = Object.values(priors.species).filter((e: any) => e.generic.some((g: any) => g.items.some((x: any) => toID(x.item) === 'choiceband'))).length;
  const withSpecs = Object.values(priors.species).filter((e: any) => e.generic.some((g: any) => g.items.some((x: any) => toID(x.item) === 'choicespecs'))).length;
  assert.ok(withBand > 50 && withSpecs > 50, `${withBand} ${withSpecs}`);
});
