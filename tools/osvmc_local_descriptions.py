#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Локальные русские описания для osvmc_ карточек (без внешнего AI).

  python tools/osvmc_local_descriptions.py --dry-run
  python tools/osvmc_local_descriptions.py --apply
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from datetime import datetime, timezone
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))

from osv01_vs_equipment_reconcile import ssh_connect, ssh_psql  # noqa: E402
from osv_durable_import import category  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
OUT_JSON = ROOT / "tests" / "reports" / "OSVMC-LOCAL-DESC.json"

PENDING_WHERE = """
  deleted_at IS NULL
  AND attrs->>'osvmc_import' = 'true'
  AND (
    coalesce(attrs->>'desc_source', '') = 'template'
    OR (
      coalesce(attrs->>'desc_source', '') = 'local'
      AND coalesce(attrs->>'description_ai_model', '') <> 'local/heuristic'
    )
  )
"""

FETCH_SQL = f"""
SELECT coalesce(json_agg(row_to_json(t) ORDER BY t.id), '[]'::json)::text
FROM (
  SELECT id, name, attrs
  FROM equipment
  WHERE {PENDING_WHERE}
  ORDER BY id
) t;
"""

CAT_RU = {
    "siz": "спецодежда и средства индивидуальной защиты",
    "it": "оргтехника и электроника",
    "tool": "инструмент или техническое оборудование",
    "height": "снаряжение для работы на высоте и страховки",
    "gas": "оборудование газового контроля и дыхательной защиты",
    "office": "мебель, климат или хозяйственное оснащение помещений",
    "other": "производственный инвентарь",
}

CAT_USE = {
    "siz": "Используется при работах на объектах, где требуется защита персонала.",
    "it": "Используется в офисе и на объектах для рабочих задач сотрудников.",
    "tool": "Нужен для монтажа, обслуживания и ремонта оборудования.",
    "height": "Служит для безопасного доступа и удержания на высоте.",
    "gas": "Применяется при контроле воздушной среды и работах в опасных зонах.",
    "office": "Обеспечивает комфорт и организацию рабочих мест.",
    "other": "Числится на балансе как основное средство или инвентарь.",
}

# (regex на полное имя, шаблон первой фразы; \\1 — первая группа при необходимости)
LEAD_RULES: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"(?i)смартфон"), "Смартфон для мобильной связи и рабочих приложений."),
    (re.compile(r"(?i)iphone"), "Смартфон Apple iPhone из линейки, указанной в наименовании."),
    (re.compile(r"(?i)pixel"), "Смартфон Google Pixel, модель и объём памяти — по наименованию."),
    (re.compile(r"(?i)ноутбук|laptop|ультрабук"), "Портативный компьютер для работы вне стационарного места."),
    (re.compile(r"(?i)монитор"), "Монитор для отображения информации с компьютера."),
    (re.compile(r"(?i)принтер|мфу"), "Печатающее устройство для документов."),
    (re.compile(r"(?i)радиостанц"), "Портативная радиостанция для связи на объекте."),
    (re.compile(r"(?i)кофемашин"), "Кофемашина для приготовления напитков в офисе."),
    (re.compile(r"(?i)болгарк|ушм|углошлиф"), "Углошлифовальная машина (болгарка) для резки и шлифовки."),
    (re.compile(r"(?i)дрель|шуруповерт|шурупверт|перфоратор"), "Электроинструмент для сверления и крепежа."),
    (re.compile(r"(?i)динамометрическ|динамоключ"), "Динамометрический ключ для контролируемого затяжения."),
    (re.compile(r"(?i)ключ\s"), "Ручной или измерительный ключ по типу из наименования."),
    (re.compile(r"(?i)набор\s+из"), "Комплект инструмента или оснастки в составе, указанном в названии."),
    (re.compile(r"(?i)ящик\s+для\s+инструмент"), "Ящик для хранения и переноски инструмента."),
    (re.compile(r"(?i)вентилятор"), "Вентилятор для подачи или отвода воздуха."),
    (re.compile(r"(?i)насос"), "Насос или узел насоса по назначению из наименования."),
    (re.compile(r"(?i)компрессор"), "Компрессор для сжатого воздуха или технологических нужд."),
    (re.compile(r"(?i)генератор"), "Генератор электроэнергии или аналогичная установка."),
    (re.compile(r"(?i)костюм|полукомбинезон|комбинезон"), "Защитный костюм или комбинезон для персонала."),
    (re.compile(r"(?i)куртка|жилет|кофта|фуфайк"), "Верхняя спецодежда по сезону и типу из названия."),
    (re.compile(r"(?i)ботинк|полуботин|сапог"), "Спецобувь для работ на объекте."),
    (re.compile(r"(?i)каск"), "Защитная каска для головы."),
    (re.compile(r"(?i)очки"), "Защитные очки для глаз."),
    (re.compile(r"(?i)респиратор|противогаз"), "Средство защиты органов дыхания."),
    (re.compile(r"(?i)маска\s+полнолиц|маска\s+свар"), "Защитная маска для лица или сварочных работ."),
    (re.compile(r"(?i)сиз\s+втягив"), "Страховочное устройство втягивающего типа (СИЗ)."),
    (re.compile(r"(?i)страховоч|привяз"), "Система страховки и удержания при работе на высоте."),
    (re.compile(r"(?i)карабин|строп|анкер"), "Элементы такелажа и страховки для высотных работ."),
    (re.compile(r"(?i)трипод"), "Трипод (опора) для высотных или спасательных работ."),
    (re.compile(r"(?i)газоанализ|сигнализатор|детектор"), "Прибор для контроля состава воздуха или газов."),
    (re.compile(r"(?i)драгер|draeger"), "Оборудование Dräger для газового контроля или защиты."),
    (re.compile(r"(?i)баллон"), "Баллон для хранения или подачи газа по типу из наименования."),
    (re.compile(r"(?i)кондицион|сплит|chigo"), "Климатическое оборудование для помещений."),
    (re.compile(r"(?i)кресло|стол|шкаф|стеллаж"), "Офисная или складская мебель."),
    (re.compile(r"(?i)видеоэндоскоп"), "Видеоэндоскоп для визуального контроля труднодоступных мест."),
    (re.compile(r"(?i)уплотнител"), "Уплотнитель или ремкомплект для узла оборудования."),
]

SPEC_PATTERNS = [
    re.compile(
        r"(?i)\b\d+[\s,.]?\d*\s*(?:квт|кВт|Вт|вт|мм|см|м\b|л\b|лит|бар|атм|кг|г\b|т\b|""|дюйм|inch)\b"
    ),
    re.compile(r"(?i)\b\d+\s*[xх×]\s*\d+(?:\s*[xх×]\s*\d+)?(?:\s*мм)?\b"),
    re.compile(r"(?i)\b(?:ip\d{2}|5g|lte|wi-?fi|usb|type-?c)\b"),
    re.compile(r"(?i)\b\d+\s*(?:gb|гб|tb|тб|mah|мАч)\b"),
    re.compile(r"(?i)\b[A-Z]{1,3}[- ]?\d{2,}[A-Z0-9\-/]*\b"),
    re.compile(r"(?i)\b(?:модель|арт\.?|art\.?)\s*[:\s]?\S+"),
]

PRICE_IN_TEXT = re.compile(r"(?i)₽|руб\.?|стоимость|цена\s|учётная\s+стоимость")
BU_SUFFIX = re.compile(r",?\s*БУ\s*\([^)]*\)", re.I)


def sql_dollar_text(s: str) -> str:
    tag = "d"
    while f"${tag}$" in s:
        tag += "x"
    return f"${tag}${s}${tag}$"


def fetch_rows(ssh) -> list[dict]:
    raw = ssh_psql(ssh, FETCH_SQL, "osvmc_fetch").strip()
    if not raw:
        return []
    return json.loads(raw)


def clean_full(full: str) -> str:
    s = BU_SUFFIX.sub("", full or "").strip()
    return re.sub(r"\s+", " ", s)


def lead_sentence(full: str, short: str) -> str:
    text = full or short
    for pat, sent in LEAD_RULES:
        if pat.search(text):
            return sent
    # первая осмысленная часть до запятой
    head = re.split(r"[,;]", text, maxsplit=1)[0].strip()
    if len(head) < 8:
        head = short or text
    low = head.lower()
    if low.startswith(("комплект", "набор", "узел", "блок")):
        return f"{head[0].upper()}{head[1:]} — комплект или узел по бухгалтерскому наименованию."
    return f"{head[0].upper()}{head[1:] if head else text} — позиция основных средств по учёту."


def extract_specs(full: str, short: str) -> list[str]:
    pool = f"{full} {short}"
    found: list[str] = []
    seen: set[str] = set()
    for pat in SPEC_PATTERNS:
        for m in pat.finditer(pool):
            frag = m.group(0).strip().strip(",;")
            key = frag.lower()
            if key in seen or len(frag) < 2:
                continue
            seen.add(key)
            found.append(frag)
    return found[:8]


def account_phrase(attrs: dict) -> str:
    acc = (attrs.get("osv_account") or "").strip()
    if acc == "MC04":
        return "Учтено по оборотно-сальдовой ведомости МЦ.04."
    if acc == "10":
        return "Учтено по счёту 10 «Материалы» в составе инвентаря."
    if acc:
        return f"Источник данных — оборотно-сальдовая ведомость, счёт {acc}."
    return "Позиция импортирована из оборотно-сальдовой ведомости."


def build_local_description(name: str, attrs: dict) -> str:
    full = clean_full(
        (attrs.get("full_name") or attrs.get("osv_name") or name or "").strip()
    )
    short = (name or attrs.get("short_name") or full).strip()
    cat_key = (attrs.get("osv_category") or category(full or short) or "other").strip()
    cat_key = cat_key if cat_key in CAT_RU else "other"

    parts: list[str] = []
    parts.append(lead_sentence(full, short))

    if full and normalize_soft(full) != normalize_soft(short):
        parts.append(f"Полное наименование по учёту: {full}.")

    specs = extract_specs(full, short)
    if specs:
        joined = "; ".join(specs[:6])
        parts.append(f"В названии указаны параметры и обозначения: {joined}.")

    parts.append(
        f"Категория: {CAT_RU[cat_key]}. {CAT_USE[cat_key]}"
    )

    qty = attrs.get("osv_qty")
    try:
        qn = int(round(float(qty))) if qty is not None else 1
    except (TypeError, ValueError):
        qn = 1
    if qn > 1:
        parts.append(f"На балансе учтено {qn} {qty_unit_word(qn)} по данным ОСВ.")

    parts.append(account_phrase(attrs))

    text = " ".join(parts)
    sents = split_sentences(text)
    if len(sents) > 6:
        sents = sents[:6]
    while len(sents) < 3 and len(parts) > len(sents):
        # редкий случай — дублируем нейтральную фразу не будем; добавим категорию
        sents.append(CAT_USE[cat_key])
        if len(sents) >= 3:
            break
    out = " ".join(sents)
    out = re.sub(r"\s+", " ", out).strip()
    if PRICE_IN_TEXT.search(out):
        raise ValueError("price leaked into description")
    return out


def qty_unit_word(n: int) -> str:
    n = abs(int(n))
    if 11 <= (n % 100) <= 19:
        return "единиц"
    r = n % 10
    if r == 1:
        return "единица"
    if 2 <= r <= 4:
        return "единицы"
    return "единиц"


def normalize_soft(s: str) -> str:
    return re.sub(r"\s+", " ", (s or "").lower().replace("ё", "е")).strip()


def split_sentences(text: str) -> list[str]:
    chunks = re.split(r"(?<=[.!?])\s+", text.strip())
    return [c for c in chunks if c]


def build_apply_sql(updates: list[dict]) -> str:
    lines = ["BEGIN;"]
    for row in updates:
        eid = int(row["id"])
        desc = row["description_ai"]
        lit = sql_dollar_text(desc)
        lines.append(
            f"""
UPDATE equipment SET
  attrs = COALESCE(attrs, '{{}}'::jsonb) || jsonb_build_object(
    'desc_source', 'local',
    'description_ai', {lit}::text,
    'description_ai_at', to_jsonb(NOW()),
    'description_ai_model', 'local/heuristic'
  ),
  updated_at = NOW()
WHERE id = {eid}
  AND {PENDING_WHERE.strip().replace(chr(10), ' ')};
"""
        )
    lines.append("COMMIT;")
    return "\n".join(lines)


def apply_sql(ssh, sql: str) -> str:
    remote = "/tmp/osvmc_local_desc_apply.sql"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(sql)
    _, out, err = ssh.exec_command(
        f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -f {remote}; rm -f {remote}",
        timeout=300,
    )
    data = out.read().decode("utf-8", "replace")
    e = err.read().decode("utf-8", "replace").strip()
    if e:
        sys.stderr.write(e[:2000] + "\n")
    return data


def count_updated(stdout: str) -> int:
    return sum(1 for line in stdout.splitlines() if line.strip().startswith("UPDATE 1"))


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--apply", action="store_true")
    ap.add_argument(
        "--force",
        action="store_true",
        help="Перезаписать и уже обновлённые local/heuristic",
    )
    args = ap.parse_args()
    if not args.dry_run and not args.apply:
        args.dry_run = True

    global PENDING_WHERE, FETCH_SQL
    if args.force:
        PENDING_WHERE = """
  deleted_at IS NULL
  AND attrs->>'osvmc_import' = 'true'
  AND attrs->>'desc_source' = 'local'
  AND attrs->>'description_ai_model' = 'local/heuristic'
"""
        FETCH_SQL = f"""
SELECT coalesce(json_agg(row_to_json(t) ORDER BY t.id), '[]'::json)::text
FROM (
  SELECT id, name, attrs
  FROM equipment
  WHERE {PENDING_WHERE}
  ORDER BY id
) t;
"""

    ssh = ssh_connect()
    try:
        rows = fetch_rows(ssh)
        generated: list[dict] = []
        for row in rows:
            attrs = row.get("attrs") or {}
            if isinstance(attrs, str):
                attrs = json.loads(attrs)
            desc = build_local_description(row.get("name") or "", attrs)
            generated.append(
                {
                    "id": row["id"],
                    "name": row.get("name"),
                    "osv_category": attrs.get("osv_category"),
                    "description_ai": desc,
                    "desc_source": "local",
                    "len": len(desc),
                    "sentences": len(split_sentences(desc)),
                }
            )

        report = {
            "generated_at": datetime.now(timezone.utc).isoformat(),
            "count": len(generated),
            "items": generated,
        }
        OUT_JSON.parent.mkdir(parents=True, exist_ok=True)
        OUT_JSON.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"dry-run report: {OUT_JSON} ({len(generated)} rows)")

        if args.apply:
            if not generated:
                print("Nothing to apply.")
                return 0
            sql = build_apply_sql(generated)
            psql_out = apply_sql(ssh, sql)
            updated = count_updated(psql_out)
            print(f"apply: UPDATE rows reported={updated} (expected {len(generated)})")

            verify = ssh_psql(
                ssh,
                f"""
SELECT
  (SELECT count(*)::text FROM equipment WHERE {PENDING_WHERE}) AS pending,
  (SELECT count(*)::text FROM equipment WHERE deleted_at IS NULL
     AND attrs->>'osvmc_import'='true'
     AND attrs->>'desc_source'='local'
     AND attrs->>'description_ai_model'='local/heuristic') AS heuristic_local;
""",
                "verify",
            ).strip()
            print(f"verify: {verify}")
    finally:
        ssh.close()

    return 0


if __name__ == "__main__":
    raise SystemExit(main())