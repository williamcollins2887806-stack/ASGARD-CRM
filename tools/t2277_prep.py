# -*- coding: utf-8 -*-
"""Готовит данные для записи анализа + просчёта тендера 2277 в CRM:
  - dv_positions (144 позиции, объём/ед./часы/срок),
  - checklist answers (10 базовых + 7 тех.),
  - analysis_crew (агрегат), visit_plan,
  - report_json (analysis) и asgard_smeta (calc).

Запуск: python tools/t2277_prep.py  → пишет tmp/t2277_docs/payload_analysis.json
"""
import sys, io, json, math
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')
from pathlib import Path

OUT = Path(__file__).resolve().parents[1] / 'tmp' / 't2277_docs'
rows = json.load(open(OUT / 'calc_rows.json', encoding='utf-8'))
print('rows', len(rows))

def parse_crew(c):
    parts = c.replace(' ', '').split('+')
    master = sl = obs = itr = 0
    for p in parts:
        if p.endswith('м'): master = int(p[:-1])
        elif p.endswith('сл'): sl = int(p[:-2])
        elif p.endswith('набл'): obs = int(p[:-4])
        elif p.endswith('ИТР'): itr = int(p[:-3])
    return sl, obs, master, itr

dv = []
tot_mh = 0.0
for i, r in enumerate(rows):
    p = r['price']
    sl, obs, master, itr = parse_crew(p['crew'])
    shifts = p['shifts']; days = p['days']
    ps_sl = (sl + obs) * shifts * days
    ps_m = master * shifts * days
    ps_i = itr * days
    # сухая трудоёмкость: слесарь-смены × 12 ч (как считает движок h_net)
    mh = round(ps_sl * 12, 1)
    tot_mh += mh
    dv.append({
        "id": f"p{i+1}",
        "name": r['name'],
        "unit": r['unit'],
        "volume": r['qty'],
        "mh": mh,
        "days": days,
        "people": sl + obs,
        "fouling": "medium",
        "period": "2027-2029",
        "period_start": None,
        "period_end": None,
        "approved": True,
        "needs_classification": False,
        "is_warranty": False,
        "labor_mode": "hours",
        "volume_source": "tz",
        "category_code": "tubes" if r['type'].startswith('ГДО') else ("plates" if 'пластинчат' in r['type'] else ("avo" if 'АВО' in r['type'] else ("chem_circuits" if 'Хим.' in r['type'] else "vessels"))),
        "method_code": "gdo" if r['type'].startswith('ГДО') else ("chem_cip" if 'Хим.' in r['type'] else ("outer" if 'АВО' in r['type'] else ("clean" if 'Зачистка' in r['type'] else "chem_cip"))),
        "section": r['sheet'],
        "crew_note": p['crew'],
        "price_no_vat": p['price'],
        "cost": p['cost'],
        "margin": p['margin'],
        "source_ref": {"document": "Приложение №1 - Перечень работ (Прайс) ЦПМ, ПСМУ на 2027-29 год", "fragment": r['sheet']},
    })

print('dv', len(dv), 'сумма mh', round(tot_mh, 1))
print('пример dv[0]:', json.dumps(dv[0], ensure_ascii=False)[:600])
print('пример dv[-1]:', json.dumps(dv[-1], ensure_ascii=False)[:600])

# суммарные чел-смены по ролям
ps_sl = ps_m = ps_i = 0
for r in rows:
    p = r['price']; sl, obs, master, itr = parse_crew(p['crew'])
    ps_sl += (sl + obs) * p['shifts'] * p['days']
    ps_m += master * p['shifts'] * p['days']
    ps_i += itr * p['days']
print('ps_sl', ps_sl, 'ps_m', ps_m, 'ps_i', ps_i)

payload = {
    "dv_positions": dv,
    "totals": {"ps_sl": ps_sl, "ps_m": ps_m, "ps_i": ps_i, "man_hours": round(tot_mh, 1),
               "cost": sum(r['price']['cost'] for r in rows), "price_no_vat": sum(r['price']['price'] for r in rows)},
    "rows": rows,
}
json.dump(payload, open(OUT / 'payload_analysis.json', 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
print('written payload_analysis.json')
