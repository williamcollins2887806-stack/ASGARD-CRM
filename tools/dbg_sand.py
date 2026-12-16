# -*- coding: utf-8 -*-
import json, sys
from decimal import Decimal as D
sys.stdout.reconfigure(encoding="utf-8")
d = json.load(open(r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tools\_lsr2.json", encoding="utf-8"))
for w in d["work"]:
    if w["code"] == "23-01-001-01":
        for k, v in w.items():
            print("%-12s %s" % (k, v))
        print()
        IOT = D(d["idx"]["ot"]); IEM = D(d["idx"]["em"]); IMAT = D(d["idx"]["mat"])
        q = D(w["qty"]); ozp = D(w["ozp"]); em = D(w["em"]); zpm = D(w["zpm"]); mat = D(w["mat"])
        print("qty        ", q)
        print("ozp base   ", ozp, " → ×", IOT, "=", ozp * IOT)
        print("em base    ", em, " →  (em-zpm)×", IEM, "=", (em - zpm) * IEM)
        print("zpm base   ", zpm, " → ×", IOT, "=", zpm * IOT)
        print("mat base   ", mat, " → ×", IMAT, "=", mat * IMAT)
        print("nr_sum     ", w["nr_sum"], "pct", w["nr_pct"], "→ ×", IOT, "=", D(w["nr_sum"]) * IOT)
        print("sp_sum     ", w["sp_sum"], "pct", w["sp_pct"], "→ ×", IOT, "=", D(w["sp_sum"]) * IOT)
        tot = ozp * IOT + (em - zpm) * IEM + zpm * IOT + mat * IMAT + D(w["nr_sum"]) * IOT + D(w["sp_sum"]) * IOT
        print("ИТОГО      ", tot)
        print()
        print("базовая цена за ед.  ", w["pz"], " × qty", q, "=", D(w["pz"]) * q)
        print("FOT базовый", D(w["fot"]), "→ ×", IOT, "=", D(w["fot"]) * IOT)
