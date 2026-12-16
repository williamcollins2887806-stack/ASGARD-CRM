#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Импорт правок РП из Excel обратно на прод.

── Как это работает ─────────────────────────────────────────────────────
РП правит `docs-output/tenders8-formulas.xlsx` (жёлтые ячейки) и пишет
причину в колонку «Почему так». Возвращает файл. Этот скрипт:

  1. Читает каждый лист тендера.
  2. Сравнивает «Чел·ч (формула)» с «Чел·ч (на проде)»: разница = правка
     нормы или объёма. Восстанавливает норму как `mh / объём`.
  3. Сравнивает состав бригады: люди и смены. Считает чел·смены и суммы.
  4. Читает параметры (ставки, налоги, наценку).
  5. Читает «Почему так» — причина становится `norm_note` / `note`.
  6. Собирает план и по флагу --apply пишет на прод.

── Почему через файл, а не «просто спросить» ────────────────────────────
Правок бывает десятки на 8 тендеров. Файл — единственный способ не потерять
ни одной и показать РП, что именно изменилось. План печатается полностью,
и его можно сверить до применения.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

from openpyxl import load_workbook  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_XLSX = ROOT / "docs-output" / "tenders8-formulas.xlsx"
PLAN = ROOT / "docs-output" / "rp-edits-plan.json"

# Индексы колонок (1-based) — те же, что в build_tenders_formulas.py
C_NO, C_NAME, C_VOL, C_UNIT, C_NORM, C_SRC, C_MH, C_MH_PROD, C_WHY = range(1, 10)
B_ROLE, B_CODE, B_CNT, B_SPD, B_PSH, B_RATE, B_SUM, B_IN_MH, B_WHY = range(1, 10)


def num(v, d=None):
    if v is None or v == "":
        return d
    try:
        n = float(v)
        return n if n == n else d
    except (TypeError, ValueError):
        return d


def txt(v):
    return str(v).strip() if v is not None else ""


def find_block(ws, title_start: str, max_row: int = 120):
    """Строка заголовка блока по началу текста в колонке 1."""
    for row in ws.iter_rows(min_row=1, max_row=max_row, max_col=1):
        c = row[0]
        if isinstance(c.value, str) and c.value.startswith(title_start):
            return c.row
    return None


def read_params(ws):
    """Параметры: label в колонке 1, значение в колонке 2."""
    out = {}
    start = find_block(ws, "1. ПАРАМЕТРЫ")
    if not start:
        return out
    LABEL2KEY = {
        "Срок работ": "work_days",
        "Смен в сутки": "shifts_per_day",
        "Длина смены": "shift_hours",
        "Потери внутри смены": "loss_min",
        "Ставка рабочего": "rate_worker",
        "Ставка мастера": "rate_master",
        "Ставка ИТР / РП": "rate_itr",
        "Ставка дня дороги": "rate_road",
        "Пайковые": "meals",
        "Проживание": "lodging",
        "СИЗ + спецодежда": "siz",
        "Дорога в одну сторону": "road_days",
        "Мобилизация / демобилизация": "mob_days",
        "Выездов бригады": "trip_count",
        "Налог на ФОТ": "fot_tax",
        "Накладные расходы": "overhead",
        "Непредвиденные": "contingency",
        "Наценка": "markup",
        "Наценка на материал": "material_markup",
        "НДС": "vat",
        "Налог на прибыль": "income_tax",
    }
    for rr in range(start + 2, start + 40):
        label = txt(ws.cell(row=rr, column=1).value)
        if not label:
            break
        key = LABEL2KEY.get(label)
        if not key:
            continue
        val = num(ws.cell(row=rr, column=2).value)
        if val is not None:
            out[key] = val
    return out


def read_works(ws):
    """Ведомость: объём, норма, чел·ч-формула, чел·ч-прод, причина.

    ВАЖНО: колонка «Чел·ч (формула)» — это ФОРМУЛА `=ROUND(C*E,3)`. Если
    прочитать её через openpyxl, придёт строка «=ROUND(...)», а не число.
    Поэтому часы Excel считаем сами: объём × норма — ровно та же арифметика,
    что в формуле. Иначе правка нормы не видна (roundtrip-тест это поймал).
    """
    out = []
    start = find_block(ws, "2. ВЕДОМОСТЬ РАБОТ")
    if not start:
        return out
    for rr in range(start + 2, start + 60):
        name = txt(ws.cell(row=rr, column=C_NAME).value)
        if not name:
            break
        if name.startswith("ИТОГО"):
            break
        vol = num(ws.cell(row=rr, column=C_VOL).value)
        norm = num(ws.cell(row=rr, column=C_NORM).value)
        raw_mh = ws.cell(row=rr, column=C_MH).value
        # Формула Excel → считаем объём × норма; число → берём как есть
        if isinstance(raw_mh, str) and raw_mh.startswith("="):
            mh_excel = round((vol or 0) * (norm or 0), 3)
        else:
            mh_excel = num(raw_mh)
        out.append({
            "row": rr,
            "idx": num(ws.cell(row=rr, column=C_NO).value),
            "name": name,
            "volume": vol,
            "unit": txt(ws.cell(row=rr, column=C_UNIT).value),
            "norm_per_unit": norm,
            "source": txt(ws.cell(row=rr, column=C_SRC).value),
            "mh_excel": mh_excel,
            "mh_prod": num(ws.cell(row=rr, column=C_MH_PROD).value),
            "why": txt(ws.cell(row=rr, column=C_WHY).value),
        })
    return out


def read_crew(ws):
    """Бригада: роль, люди в смену, смены, ставка, причина."""
    out = []
    start = find_block(ws, "3. БРИГАДА")
    if not start:
        return out
    for rr in range(start + 2, start + 40):
        role = txt(ws.cell(row=rr, column=B_ROLE).value)
        if not role:
            break
        if role.startswith("ФОТ"):
            break
        out.append({
            "row": rr,
            "role": role,
            "code": txt(ws.cell(row=rr, column=B_CODE).value),
            "count": num(ws.cell(row=rr, column=B_CNT).value),
            "shifts": num(ws.cell(row=rr, column=B_SPD).value),
            "rate": num(ws.cell(row=rr, column=B_RATE).value),
            "why": txt(ws.cell(row=rr, column=B_WHY).value),
        })
    return out


def build_plan(xlsx: Path, prod: dict | None = None) -> dict:
    """Сравнивает Excel с прод-снимком. Правка = реальное отличие, не всё подряд."""
    prod = prod or {}
    wb = load_workbook(xlsx)
    plan = {"file": str(xlsx), "tenders": [], "summary": {"changed_works": 0,
                                                         "changed_crew": 0,
                                                         "changed_params": 0,
                                                         "notes_only": 0}}
    for name in wb.sheetnames:
        if name == "Сводка":
            continue
        try:
            tid = int(name.lstrip("#"))
        except ValueError:
            continue
        ws = wb[name]
        params = read_params(ws)
        works = read_works(ws)
        crew = read_crew(ws)
        p_prod = (prod.get(tid) or {}).get("params") or {}
        pos_prod = (prod.get(tid) or {}).get("positions") or []
        crew_prod = ((prod.get(tid) or {}).get("crew") or {}).get("roles") or []

        # ── Правки работ: часы отличаются от прод-значения ────────────────
        # Сопоставление по (название + порядковый номер), а не только по
        # названию: на #2170 две позиции «Песко-дробеструйная очистка… 303А»
        # и «…303Б» обрезаются до одинаковых 60 символов, и причина второй
        # проверялась против первой (roundtrip это поймал как ложное
        # «пояснение»). Индекс в ведомости — стабильный ключ.
        work_edits = []
        for wi, w in enumerate(works):
            mh_excel = w.get("mh_excel")
            mh_prod = w.get("mh_prod")
            why = w.get("why") or ""
            if mh_excel is None:
                continue
            delta = None
            if mh_prod is not None:
                delta = round(mh_excel - mh_prod, 3)
            if delta is not None and abs(delta) > 0.01:
                work_edits.append({
                    "row": w["row"], "idx": w["idx"], "name": w["name"],
                    "volume": w["volume"], "unit": w["unit"],
                    "mh_prod": mh_prod, "mh_new": mh_excel, "delta": delta,
                    "norm_per_unit": w["norm_per_unit"],
                    "why": why or "(причина не указана)",
                })
            elif why:
                # Причина без правки часов — пояснение, не изменение.
                pos_match = pos_prod[wi] if wi < len(pos_prod) else None
                old_note = str((pos_match or {}).get("norm_note") or "")
                norm = lambda s: " ".join(str(s or "").split()).lower()
                same = norm(why)[:120] == norm(old_note)[:120]
                if not same:
                    work_edits.append({
                        "row": w["row"], "idx": w["idx"], "name": w["name"],
                        "note_only": True,
                        "mh_prod": mh_prod, "mh_new": mh_excel, "why": why,
                    })

        # ── Правки бригады: люди или смены отличаются от прода ────────────
        crew_edits = []
        for c in crew:
            if c["count"] is None:
                continue
            prod_role = next((x for x in crew_prod
                              if str(x.get("role_code") or "") == c["code"]), None)
            if not prod_role:
                continue
            pc = num(prod_role.get("count"))
            ps = num(prod_role.get("shifts_per_day"))
            if pc is None:
                continue
            changed = (abs((c["count"] or 0) - pc) > 1e-9)
            if ps is not None and c["shifts"] is not None:
                changed = changed or (abs(c["shifts"] - ps) > 1e-9)
            if changed:
                crew_edits.append({
                    "row": c["row"], "role": c["role"], "code": c["code"],
                    "count": c["count"], "shifts": c["shifts"], "rate": c["rate"],
                    "was_count": pc, "was_shifts": ps,
                    "why": c["why"],
                })

        # ── Правки параметров: сравниваем численно ────────────────────────
        param_edits = {}
        for k, v in params.items():
            old = p_prod.get(k)
            if old is None:
                continue
            try:
                same = abs(float(v) - float(old)) < 1e-9
            except (TypeError, ValueError):
                same = (v == old)
            if not same:
                param_edits[k] = {"from": old, "to": v}

        if work_edits or crew_edits or param_edits:
            plan["tenders"].append({
                "tid": tid,
                "params": params,
                "param_edits": param_edits,
                "works": work_edits,
                "crew": crew_edits,
            })
            plan["summary"]["changed_works"] += sum(
                1 for w in work_edits if not w.get("note_only"))
            plan["summary"]["notes_only"] += sum(
                1 for w in work_edits if w.get("note_only"))
            plan["summary"]["changed_crew"] += len(crew_edits)
            plan["summary"]["changed_params"] += len(param_edits)

    return plan


def print_plan(plan: dict) -> None:
    print(f"Файл: {plan['file']}")
    s = plan["summary"]
    print(f"Тендеров с правками: {len(plan['tenders'])} · "
          f"позиций изменено: {s['changed_works']} · ролей в бригаде: {s['changed_crew']} · "
          f"параметров: {s['changed_params']} · пояснений: {s.get('notes_only', 0)}\n")
    if not plan["tenders"]:
        print("Правок нет — Excel совпадает с продом.")
        return
    for t in plan["tenders"]:
        print(f"{'=' * 74}\n#{t['tid']}")
        pe = t.get("param_edits") or {}
        if pe:
            print(f"  Параметры изменены ({len(pe)}):")
            for k, v in pe.items():
                print(f"    {k}: {v['from']} → {v['to']}")
        real = [w for w in t["works"] if not w.get("note_only")]
        notes = [w for w in t["works"] if w.get("note_only")]
        if real:
            print(f"  Работы изменены ({len(real)}):")
            for w in real:
                print(f"    стр.{w['row']:>3} {w['name'][:50]:<50} "
                      f"{w['mh_prod']} → {w['mh_new']} чел·ч ({w['delta']:+.1f})")
                print(f"           причина: {w['why'][:110]}")
        if notes:
            print(f"  Пояснения без правки часов ({len(notes)}):")
            for w in notes:
                print(f"    стр.{w['row']:>3} {w['name'][:50]:<50} — {w['why'][:80]}")
        if t["crew"]:
            print(f"  Бригада изменена ({len(t['crew'])}):")
            for c in t["crew"]:
                print(f"    {c['role']:<24} было {c['was_count']}×{c['was_shifts']} → "
                      f"стало {c['count']}×{c['shifts']}"
                      + (f" — {c['why'][:46]}" if c["why"] else ""))
        print()


def main() -> int:
    ap = argparse.ArgumentParser(description="Импорт правок РП из Excel")
    ap.add_argument("--xlsx", default=str(DEFAULT_XLSX), help="путь к файлу РП")
    ap.add_argument("--apply", action="store_true", help="применить на прод")
    ap.add_argument("--plan-out", default=str(PLAN), help="куда сохранить план")
    ap.add_argument("--fresh", action="store_true",
                    help="снять свежий снимок с прода перед сравнением (рекомендуется)")
    args = ap.parse_args()

    xlsx = Path(args.xlsx)
    if not xlsx.exists():
        print("нет файла:", xlsx)
        return 1

    # Прод-снимок нужен, чтобы отличить правку РП от исходных значений.
    # ⚠ Снимок в docs-output снимается при сборке — он может отставать от
    # прода. Поэтому перед сравнением обновляем его с живого прода: иначе
    # любая правка, сделанная в БД после снимка, выглядит как «пояснение РП».
    prod = {}
    snap = ROOT / "docs-output" / "tenders8-norms.json"
    if args.fresh:
        print("Снимаю свежий снимок с прода…")
        import subprocess  # noqa: PLC0415
        subprocess.run([sys.executable, str(ROOT / "tools" / "export_tenders_xlsx_data.py")],
                       check=False, capture_output=True)
    if snap.exists():
        for d in json.loads(snap.read_text(encoding="utf-8")):
            prod[d.get("tid")] = d
    else:
        print("ВНИМАНИЕ: нет прод-снимка, все значения будут считаться правками")

    plan = build_plan(xlsx, prod)
    Path(args.plan_out).write_text(json.dumps(plan, ensure_ascii=False, indent=1), encoding="utf-8")
    print_plan(plan)
    print(f"план сохранён: {args.plan_out}")

    if not args.apply:
        print("\nЭто план. Чтобы применить на прод: --apply")
        return 0

    print("\n── Применение на прод ──")
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import apply_rp_plan  # noqa: E402
    return apply_rp_plan.apply(plan)


if __name__ == "__main__":
    raise SystemExit(main())
