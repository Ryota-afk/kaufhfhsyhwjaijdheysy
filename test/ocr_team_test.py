"""tools/env/ocr_team.py の、画像を使わない部分の確かめ（python3 test/ocr_team_test.py）"""
import sys
sys.path.insert(0, 'tools/env')
import ocr_team as O

base = {'hp': 95, 'atk': 60, 'def': 79, 'spa': 100, 'spd': 125, 'spe': 81}   # ミロカロス
st = lambda val, pt, arrow: {'val': dict(zip(base, val)), 'pt': dict(zip(base, pt)), 'arrow': dict(zip(base, arrow))}
# 実際の画面（2026-08-16 の投稿）の数字
full = st([{202}, {72}, {131}, {134}, {145}, {101}], [{32}, {0}, {32}, {2}, {0}, {0}], [0, -1, 0, 1, 0, 0])
assert O.solve_points(O.stat_options(full, base)) == {'hp': 32, 'atk': 0, 'def': 32, 'spa': 2, 'spd': 0, 'spe': 0}
# 端が欠けた数字（131 → 31）と、読めないポイント（72 は 0 と 1 の2通り）は、合計66で決まる
part = st([{202}, {72}, {31}, {134}, {145}, {101}], [{32}, set(), {32}, {2}, {0}, {0}], [0, -1, 0, 1, 0, 0])
assert O.solve_points(O.stat_options(part, base)) == {'hp': 32, 'atk': 0, 'def': 32, 'spa': 2, 'spd': 0, 'spe': 0}
# 計算と合わない数字（別の種族の実数値）は使わない
assert O.solve_points(O.stat_options(st([{150}, {72}, {131}, {134}, {145}, {101}], [{32}, {0}, {32}, {2}, {0}, {0}], [0, -1, 0, 1, 0, 0]), base)) is None
# 枠の位置：1920×1080 の「能力」の画面
b = O.boxes((608, 222, 363), False)
assert [round(x) for x in b[0]] == [188, 264, 930, 481] and [round(x) for x in b[5]] == [988, 697, 1730, 915], b
print('ok')
