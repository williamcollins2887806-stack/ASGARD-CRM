# -*- coding: utf-8 -*-
"""Готовит payload (report_json, checklist) для обновления карточки 2277 под 143 позиции."""
import sys, io, json
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')
from pathlib import Path
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'tools'))
import t2277_report as rep

rj, totals, smeta = rep.build_report_json()
print('dv', len(rj['dv_positions']), 'price', totals['price_no_vat'], 'cost', totals['cost'], 'mh', totals['man_hours'])
print('smeta:', len(smeta['rows']), 'rows | work_days', smeta['totals']['work_days'], '| ps', smeta['totals']['person_shifts'])

# сохраняем локально
out = ROOT / 'tmp' / 't2277_docs'
json.dump(rj, open(out / 'rj_143.json', 'w', encoding='utf-8'), ensure_ascii=False)
json.dump(rep.CHECKLIST, open(out / 'cl_143.json', 'w', encoding='utf-8'), ensure_ascii=False)
print('saved')
