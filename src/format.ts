// 対戦の形式（Showdown の形式の名前）。data/season/current.json の format から読む（コードに直接書かない。2026-12-02 M-D への対応）。
// サイト（Vite）でも Node（tsx）でも同じものを使う。
import season from '../data/season/current.json' with { type: 'json' };

export const FORMAT: string = season.format;
/** M-D より前の対戦記録には形式が書かれていない。そのときはこれ（M-C）とみなす */
export const LEGACY_FORMAT = 'gen9championsbssregmc';
