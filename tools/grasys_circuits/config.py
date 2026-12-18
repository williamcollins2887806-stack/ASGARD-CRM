# -*- coding: utf-8 -*-
"""Конфиг пайплайна контуров Грасис."""
from __future__ import annotations

from pathlib import Path

DESKTOP_PACK = Path(r"C:\Users\Nikita-ASGARD\Desktop\Грасис_обезжиривание_кислород")
PERECHEN_XLSX = (
    DESKTOP_PACK
    / "01_Исходные_документы"
    / "02_Приложение_Перечень линий под обезжиривание.xlsx"
)
OUT_DIR = DESKTOP_PACK / "04_Контуры_3D"
NWD_PATH = Path(r"C:\Users\Nikita-ASGARD\Downloads\Кислородопроводы под обезжиривание.nwd")

# Ряд DN для «соседнего» шага
DN_SERIES = [20, 25, 32, 40, 50, 80, 100, 125, 150, 250, 350]

GAP_M_MAX = 10.0
PATH_M_MAX = 100.0
LEN_MATCH_PCT = 5.0
LEN_MATCH_ABS_M = 0.5

# Лимиты упаковки исходных контуров (как в calc_circuit_schedule)
PACK_LIMITS = {
    "S": {"max_lines": 5, "max_m": 25.0},  # DN ≤ 32
    "M": {"max_lines": 4, "max_m": 40.0},  # DN ≤ 80
    "L": {"max_lines": 2, "max_m": 120.0},
}

# DN → условный фланец (assumed, ГОСТ 12820/12821 ряд PN10/16 упрощённо)
# ёлка — условный хвостовик под шланг того же DN
FLANGE_MAP = {
    20: {"flange": "DN20 PN10/16", "bolt": "4×M12", "hose_barb": "ёлка 20 мм", "hose_dn": 20},
    25: {"flange": "DN25 PN10/16", "bolt": "4×M12", "hose_barb": "ёлка 25 мм", "hose_dn": 25},
    32: {"flange": "DN32 PN10/16", "bolt": "4×M16", "hose_barb": "ёлка 32 мм", "hose_dn": 32},
    40: {"flange": "DN40 PN10/16", "bolt": "4×M16", "hose_barb": "ёлка 40 мм", "hose_dn": 40},
    50: {"flange": "DN50 PN10/16", "bolt": "4×M16", "hose_barb": "ёлка 50 мм", "hose_dn": 50},
    80: {"flange": "DN80 PN10/16", "bolt": "8×M16", "hose_barb": "ёлка 80 мм / переход на 50", "hose_dn": 50},
    100: {"flange": "DN100 PN10/16", "bolt": "8×M16", "hose_barb": "ёлка 50–80 мм через переход", "hose_dn": 50},
    125: {"flange": "DN125 PN10/16", "bolt": "8×M16", "hose_barb": "ёлка 50–80 мм через переход", "hose_dn": 50},
    150: {"flange": "DN150 PN10/16", "bolt": "8×M20", "hose_barb": "ёлка 50–80 мм через переход", "hose_dn": 50},
    250: {"flange": "DN250 PN10/16", "bolt": "12×M20", "hose_barb": "индивидуальный переход", "hose_dn": 80},
    350: {"flange": "DN350 PN10/16", "bolt": "12×M24", "hose_barb": "индивидуальный переход", "hose_dn": 80},
}
