#!/usr/bin/env python3
"""Калибровка порога на накопленных событиях и парах эталонов.

    python tools/calibrate.py            # отчёт по всем парам в базе
    python tools/calibrate.py --suggest  # плюс рекомендация порога/отрыва

Считает два распределения:
  genuine  — лучший score кадра против правильного сотрудника
  impostor — лучший score кадра против чужого
По ним видно, где ставить порог, и есть ли вообще разделение.

Для настоящей калибровки нужны кадры «в поле»: сначала enroll, потом несколько
снимков в разных условиях через /identify и /verify — они и попадут в аудит.
"""

from __future__ import annotations

import argparse
import itertools
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--suggest", action="store_true")
    ap.add_argument("--json", default=str(ROOT / "tests" / "reports" / "face-calibration.json"))
    args = ap.parse_args()

    from api import storage
    from core.arcface import from_bytes
    from core.matching import cosine

    storage.init_db()

    with storage.connect() as conn:
        rows = conn.execute(
            "SELECT e.employee_id, e.model_id, e.dim, e.vector FROM embeddings e "
            "JOIN employees emp ON emp.id = e.employee_id AND emp.deleted_at IS NULL"
        ).fetchall()

    if not rows:
        print("Нет эталонов — сначала enroll сотрудников.")
        return 2

    by_emp: dict[str, list] = {}
    for r in rows:
        by_emp.setdefault(r["employee_id"], []).append(from_bytes(r["vector"], r["dim"]))

    genuine: list[dict] = []
    impostor: list[dict] = []

    for emp, refs in by_emp.items():
        # genuine: каждый эталон против остальных эталонов того же человека
        for a, b in itertools.combinations(refs, 2):
            genuine.append({"employee_id": emp, "score": round(cosine(a, b), 4), "kind": "intra"})

    ids = list(by_emp.keys())
    for e1, e2 in itertools.combinations(ids, 2):
        # impostor: лучший из пар «эталон e1 vs эталон e2»
        best = -1.0
        for a in by_emp[e1]:
            for b in by_emp[e2]:
                best = max(best, cosine(a, b))
        impostor.append({"a": e1, "b": e2, "score": round(best, 4), "kind": "inter"})

    def stats(values: list[float]) -> dict:
        if not values:
            return {"n": 0}
        s = sorted(values)

        def q(p: float) -> float:
            idx = min(len(s) - 1, max(0, int(round(p * (len(s) - 1)))))
            return round(s[idx], 4)

        return {"n": len(s), "min": round(s[0], 4), "p05": q(0.05), "p50": q(0.5),
                "p95": q(0.95), "max": round(s[-1], 4)}

    g = stats([x["score"] for x in genuine])
    i = stats([x["score"] for x in impostor])

    # в накопленном журнале — реальные события с сервера
    journal = storage.calibration()

    print(f"Эталонов: {sum(len(v) for v in by_emp.values())} на {len(by_emp)} человек")
    print(f"\nСвои пары (genuine):     n={g.get('n', 0)}  min={g.get('min')}  p05={g.get('p05')}  "
          f"p50={g.get('p50')}  max={g.get('max')}")
    print(f"Чужие пары (impostor):   n={i.get('n', 0)}  min={i.get('min')}  p50={i.get('p50')}  "
          f"p95={i.get('p95')}  max={i.get('max')}")

    suggestion = {"ready": False, "threshold": None, "margin": None, "note": ""}
    if g.get("n") and i.get("n"):
        gap_lo, gap_hi = i["max"], g["min"]
        if gap_hi > gap_lo:
            threshold = round((gap_lo + gap_hi) / 2, 3)
            margin = round(max(0.03, min(0.12, (gap_hi - gap_lo) * 0.25)), 3)
            suggestion = {
                "ready": True,
                "threshold": threshold,
                "margin": margin,
                "note": f"Разрыв {gap_lo:.3f}…{gap_hi:.3f}. Порог посередине, отрыв — четверть разрыва.",
            }
        else:
            suggestion = {
                "ready": False,
                "threshold": None,
                "margin": None,
                "note": (f"Классы пересекаются: максимум чужого {gap_lo:.3f} ≥ минимум своего {gap_hi:.3f}. "
                         "Нужны более качественные кадры или больше эталонов."),
            }
    else:
        suggestion["note"] = "Мало пар: нужны >=2 эталона на человека и >=2 человека."

    print(f"\nЖурнал: {journal['sample']['events']} событий "
          f"(свои {journal['sample']['genuine']}, чужие {journal['sample']['impostor']})")
    print(f"Подсказка сервера: {journal['suggestion']['note']}")

    print(f"\nКАЛИБРОВКА: {suggestion['note']}")
    if suggestion["ready"]:
        print(f"  предложение → порог {suggestion['threshold']}, отрыв {suggestion['margin']}")

    report = {
        "enrolled": {"people": len(by_emp), "embeddings": sum(len(v) for v in by_emp.values())},
        "genuine": g,
        "impostor": i,
        "genuine_pairs": genuine,
        "impostor_pairs": impostor,
        "journal": journal,
        "suggestion": suggestion,
    }
    out = Path(args.json)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"\nотчёт: {out}")

    if args.suggest and suggestion["ready"]:
        storage.set_settings(
            {"threshold": str(suggestion["threshold"]), "margin": str(suggestion["margin"])},
            actor="calibrate.py",
        )
        print(f"применено: threshold={suggestion['threshold']} margin={suggestion['margin']}")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
