#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Импорт долговечного из МЦ.04 + счёт 10 → equipment (прод).

Исключаем химию, металлопрокат, расходники (уже потрачено / можно потратить).
Карточки + цены + очередь описаний. Фото НЕ ставим.

  python tools/osv_durable_import.py --dry-run
  python tools/osv_durable_import.py --apply
  python tools/osv_durable_import.py --apply --desc
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
import uuid
from collections import Counter
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))

from osv01_vs_equipment_reconcile import (  # noqa: E402
    normalize_name,
    sql_literal,
    sql_num,
    ssh_connect,
    ssh_psql,
)
from osv_folder_vs_crm_audit import (  # noqa: E402
    best_hit,
    build_index,
    load_crm,
    parse_mc04,
    parse_osv10_xls,
)

FOLDER = Path(r"D:\СРМ\Учредительные документы\Бух. отчеты\ОСВ")
OUT_DIR = Path(__file__).resolve().parents[1] / "tests" / "reports"
OUT_JSON = OUT_DIR / "OSV-DURABLE-IMPORT.json"
OUT_MD = OUT_DIR / "OSV-DURABLE-IMPORT.md"

# --- фильтр: потраченное / расходное ---
EXCLUDE_RE = re.compile(
    r"(?ix)"
    r"ингибитор|растворитель|нейтрал(?:изующ|ьный)|поглотитель|теплоноситель|"
    r"эритроборат|cortec|nalco|флэк|снпх|хим[ие]|кислотн|щелочн|нефрас|"
    r"пассивац|антикорроз|депрессор|парафиноотлож|коррозии|средство\s+для|"
    r"реагент|натр\s+едкий|едк(?:ий|ое)|этиленгликоль|"
    r"труба|трубы|лист\s+|фланец|днище|металлоконструк|профильн|aisi|"
    r"гост\s*9941|nb\s*rf|welding\s*neck|сталь\s+10х|10х17|горячеката|"
    r"электросварн|"
    r"фильтроэлемент|фильтровальн|мешки|мешок|еврокуб|мкр\s+|канистр|"
    r"емкость\s+\d|контейнер\s+31|1%\s+(?:нейтрализ|моющий)|"
    r"сварочн(?:ые|ая|ый)\s+(?:проволока|электрод)|электрод\s+|проволока\s+|"
    r"болт\s+|гайка\s+|шайба\s+|саморез|гвозд|скотч|лента\s+|"
    r"краск|грунт|уайт.?спирит|герметик|смазк|масло\s+|солидол|"
    r"перчатк|салфетк|ветошь|пленк|стрейч|фольга|цемент|песок|щебень|бетон|"
    r"sca-\d|мхк-\d|^<\.\.\.>$|комплект\s+для\s+монтажа|"
    r"камлок|клапан|задвижк|кондуктор\s+для|патрон|сверло|диск\s+отрезн|"
    r"рукав\s+(?:гофр|для\s+пара|мбс|из\s+нерж)|хомут|гибкий\s+вал|"
    r"фильтр\s|скруббер|моющая\s+головка|фитинги|отвод\s+|тройник|"
    r"шпильк|гайк|прокладк|уплотнен|уплотнител|манжет|ремень\s"
)

# явный keep (особенно для счёта 10)
KEEP_RE = re.compile(
    r"(?ix)"
    r"болгар|ушм|дрель|шуруповерт|шурупверт|ключ\s|набор\s+из|тиск|отверт|"
    r"молот|кувалд|лом\s|перфоратор|пила|фен\s|маска\s+свар|трипод|лебед|"
    r"вентилятор|насос|компрессор|генератор|"
    r"костюм|куртка|ботинк|полуботин|кофта|каск|сапог|жилет|очки\s|"
    r"респиратор|противогаз|полукомбинезон|комбинезон|фуфайк|подшлем|балаклав|"
    r"смартфон|iphone|pixel|galaxy|монитор|ноутбук|laptop|ультрабук|"
    r"компьютер|\bпк\b|планшет|телевизор|радиостанц|кофемашин|принтер|мфу|"
    r"сканер|аккумулятор|rawpower|rawpover|"
    r"сиз\s+втягив|карабин|строп\s|анкер|страховоч|привяз|hb[\s\-]|скала|"
    r"баллон\s+арматех|маска\s+полнол|драгер|draeger|сигнализатор|"
    r"газоанализ|детектор|"
    r"кресло|стол\s|шкаф|стеллаж|сплит|кондицион|chigo|"
    r"динамометр|динамоключ|king\s*tony|hilti|dewalt|зубр|makita|tornado|"
    r"видеоэндоскоп|бокс\s+автомобил|ящик\s+для\s+инструмент|"
    r"no\.?\s*k\s+набор|x-spark|tetchair"
)


def category(name: str) -> str:
    n = name.lower()
    if re.search(
        r"костюм|куртка|ботинк|полуботин|кофта|каск|сапог|жилет|очки|"
        r"респиратор|противогаз|полукомбинезон|комбинезон|фуфайк",
        n,
    ):
        return "siz"
    if re.search(
        r"смартфон|iphone|pixel|galaxy|монитор|ноутбук|laptop|ультрабук|"
        r"компьютер|\bпк\b|планшет|телевизор|радиостанц|принтер|кофемашин",
        n,
    ):
        return "it"
    if re.search(
        r"сиз\s+втягив|карабин|строп|анкер|страховоч|привяз|hb[\s\-]|скала|трипод",
        n,
    ):
        return "height"
    if re.search(
        r"баллон|маска\s+полнол|драгер|draeger|сигнализатор|газоанализ|детектор",
        n,
    ):
        return "gas"
    if re.search(
        r"болгар|ушм|дрель|ключ|набор|тиск|отверт|молот|кувалд|лом|"
        r"перфоратор|пила|фен|маска\s+свар|вентилятор|насос|компрессор|"
        r"генератор|hilti|dewalt|зубр|king|ящик\s+для\s+инструмент|"
        r"видеоэндоскоп|tornado",
        n,
    ):
        return "tool"
    if re.search(r"кресло|стол|шкаф|стеллаж|сплит|кондицион|chigo|бокс\s+авто", n):
        return "office"
    return "other"


def decide(name: str, account: str) -> str:
    n = (name or "").strip()
    if not n or n == "<...>":
        return "exclude"
    if EXCLUDE_RE.search(n):
        return "exclude"
    if KEEP_RE.search(n):
        return "keep"
    # МЦ.04 — инвентарь в эксплуатации: по умолчанию берём, если не расходник
    if account == "MC04":
        return "keep_mc04"
    return "exclude"


def make_short_name(full: str) -> str:
    s = str(full or "").strip()
    s = re.sub(r",?\s*БУ\s*\([^)]*\)", "", s, flags=re.I)
    s = re.sub(r"\s*\((\d+)\)\s*$", "", s)
    s = re.sub(r"\s+", " ", s).strip()
    reps = [
        (r"^Смартфон\s+", ""),
        (r"^Ноутбук\s+", ""),
        (r"^Ультрабук\s+", ""),
        (r"^Монитор\s+", "Монитор "),
        (r"^Костюм мужской\s+", "Костюм "),
        (r"^СИЗ втягивающего типа\s+", "СИЗ втяг. "),
        (r"^Углошлифмашина\s*\(болгарка\)\s*", "Болгарка "),
        (r"^ЗУБР Профессионал ушм\s*", "УШМ ЗУБР "),
        (r"^Маска сварщика\s+", "Маска сварщика "),
        (r"^Маска полнолицевая\s+", "Маска "),
        (r"^Сигнализатор горючих газов\s+", "Сигнализатор "),
        (r"^Ключ динамометрический\s+", "Ключ динам. "),
        (r"^Вентилятор\s+", "Вентилятор "),
        (r'^Трипод\s+"?СКАЛА"?\s*', "Трипод СКАЛА "),
    ]
    for pat, to in reps:
        s = re.sub(pat, to, s, flags=re.I)
    s = re.sub(r"\s+", " ", s).strip()
    if len(s) <= 72:
        return s or str(full)[:72]
    cut = s[:72]
    sp = cut.rfind(" ")
    return (cut[:sp] if sp > 40 else cut).rstrip(" ,;.-")


def model_key(full_name: str, prefix: str = "osvmc_") -> str:
    base = normalize_name(full_name)
    digest = hashlib.sha1(base.encode("utf-8")).hexdigest()[:16]
    return f"{prefix}{digest}"


def unit_price(total: float | None, qty: float | None) -> float | None:
    if total is None:
        return None
    q = float(qty or 1)
    if q <= 0:
        q = 1
    return round(float(total) / q, 2)


def collect_candidates() -> list[dict]:
    mc04 = parse_mc04(
        FOLDER / "Оборотно-сальдовая ведомость по счету МЦ.04 за 3 квартал 2025 г..xlsx"
    )
    os10a = parse_osv10_xls(
        FOLDER / "Оборотно-сальдовая ведомость по счету 10 за 01.01.2024 - 12.08.2024.xls"
    )
    os10b = parse_osv10_xls(
        FOLDER / "Оборотно-сальдовая ведомость по счету 10 за 9 месяцев 2024 г..xls"
    )
    os10_by = {x["base"]: x for x in os10a}
    for x in os10b:
        os10_by[x["base"]] = x

    items: list[dict] = []
    seen = set()
    for src, account in ((mc04, "MC04"), (list(os10_by.values()), "10")):
        for it in src:
            d = decide(it["name"], account)
            if not d.startswith("keep"):
                continue
            b = it["base"]
            # приоритет МЦ.04 над 10 при дублях
            if b in seen:
                continue
            seen.add(b)
            total = it.get("price")
            qty = float(it.get("qty") or 1)
            up = unit_price(total, qty)
            items.append(
                {
                    "name": it["name"],
                    "base": b,
                    "short": make_short_name(it["name"]),
                    "account": account,
                    "source": it.get("source"),
                    "qty": qty,
                    "total_price": total,
                    "unit_price": up,
                    "category": category(it["name"]),
                    "decision": d,
                    "key": model_key(it["name"]),
                }
            )
    return items


def filter_missing(items: list[dict], crm: list[dict], index: dict) -> tuple[list, list]:
    to_create = []
    already = []
    for it in items:
        score, hit = best_hit(it["base"], crm, index)
        if hit and score >= 0.78:
            already.append({**it, "crm_id": hit["id"], "crm_name": hit["name"], "score": round(score, 3)})
        else:
            to_create.append(it)
    return to_create, already


def template_desc(it: dict) -> str:
    short = it["short"]
    full = it["name"]
    qty = int(round(float(it.get("qty") or 1)))
    up = it.get("unit_price")
    cat = {
        "siz": "Средство индивидуальной защиты / спецодежда",
        "it": "Оргтехника / электроника",
        "tool": "Инструмент / оборудование",
        "height": "Высотное и спасательное снаряжение",
        "gas": "Газоанализ / дыхательная защита",
        "office": "Офис / климат / мебель",
        "other": "Производственный инвентарь",
    }.get(it.get("category") or "other", "Производственный инвентарь")
    parts = [
        f"{short} — {cat.lower()}.",
        f"Полное наименование по учёту: {full}.",
    ]
    if up is not None:
        parts.append(f"Учётная стоимость единицы: {float(up):.2f} ₽.")
    if qty > 1:
        parts.append(f"Количество по ОСВ: {qty} шт.")
    parts.append(f"Источник: оборотно-сальдовая ведомость, счёт {it['account']}.")
    return " ".join(parts)


def build_sql(to_create: list[dict], enqueue_desc: bool) -> str:
    stmts = [
        "BEGIN;",
        """
DO $$
DECLARE
  actor_id INT;
  wh_id INT;
  eq_id INT;
  qr UUID;
BEGIN
  SELECT id INTO actor_id FROM users WHERE role='ADMIN' AND coalesce(is_active,true) ORDER BY id LIMIT 1;
  IF actor_id IS NULL THEN SELECT id INTO actor_id FROM users ORDER BY id LIMIT 1; END IF;
  SELECT id INTO wh_id FROM warehouses WHERE is_main IS TRUE LIMIT 1;
""",
    ]
    for it in to_create:
        short = it["short"]
        full = it["name"]
        key = it["key"]
        up = it["unit_price"]
        qty = max(1, int(round(float(it["qty"] or 1))))
        inv = f"OSVMC-{uuid.uuid4().hex[:10].upper()}"
        notes = (
            f"Импорт ОСВ {it['account']} ({it.get('source')}); "
            f"qty={qty}; total={it.get('total_price')}"
        )
        desc = template_desc(it)
        attrs = {
            "osvmc_import": True,
            "osv_account": it["account"],
            "osv_name": full,
            "full_name": full,
            "short_name": short,
            "osv_total_price": it.get("total_price"),
            "osv_qty": qty,
            "osv_unit_price": up,
            "osv_category": it["category"],
            "desc_source": "template",
            "description_ai": desc,
        }
        attrs_json = json.dumps(attrs, ensure_ascii=False).replace("'", "''")
        stmts.append(
            f"""
  INSERT INTO market_card_archetypes(key, title, prompt_hint, status, updated_at)
  VALUES ({sql_literal(key)}, {sql_literal(short)}, {sql_literal(full[:240])},
          'ready', NOW())
  ON CONFLICT (key) DO UPDATE SET
    title=EXCLUDED.title, prompt_hint=EXCLUDED.prompt_hint, updated_at=NOW();

  qr := gen_random_uuid();
  INSERT INTO equipment (
    name, inventory_number, qr_uuid, qr_code,
    purchase_price, book_value, quantity, unit,
    status, warehouse_id, condition, notes, attrs,
    market_card_key, created_by, created_at, updated_at
  ) VALUES (
    {sql_literal(short)}, {sql_literal(inv)}, qr, qr::text,
    {sql_num(up)}, {sql_num(up)}, {qty}, 'шт',
    'on_warehouse', wh_id, 'good', {sql_literal(notes)},
    '{attrs_json}'::jsonb,
    {sql_literal(key)}, actor_id, NOW(), NOW()
  ) RETURNING id INTO eq_id;
"""
        )
        if enqueue_desc:
            stmts.append(
                f"""
  INSERT INTO market_ai_jobs(entity_type, entity_id, archetype_key, job_type, status, payload, next_run_at)
  VALUES ('equipment', eq_id, {sql_literal(key)}, 'description', 'pending',
          jsonb_build_object('source','osv_durable_import','upgrade_template', true), NOW());
"""
            )

    stmts.append("END $$;")
    stmts.append("COMMIT;")
    return "\n".join(stmts)


def write_report(items: list[dict], to_create: list[dict], already: list[dict], excluded_counts: dict) -> None:
    by_cat = Counter(x["category"] for x in to_create)
    by_acc = Counter(x["account"] for x in to_create)
    report = {
        "candidates_total": len(items),
        "already_in_crm": len(already),
        "to_create": len(to_create),
        "by_category": dict(by_cat),
        "by_account": dict(by_acc),
        "excluded_filter_note": "химия/металл/расходники отфильтрованы до сверки",
        "rows": [
            {
                "name": x["name"],
                "short": x["short"],
                "account": x["account"],
                "qty": x["qty"],
                "unit_price": x["unit_price"],
                "category": x["category"],
                "key": x["key"],
            }
            for x in sorted(to_create, key=lambda z: (-(z["unit_price"] or 0), z["name"]))
        ],
    }
    OUT_JSON.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    lines = [
        "# Импорт долговечного ОСВ (МЦ.04 + 10)",
        "",
        f"- Кандидаты после фильтра: **{len(items)}**",
        f"- Уже в CRM: **{len(already)}**",
        f"- К созданию: **{len(to_create)}**",
        f"- По счетам: {dict(by_acc)}",
        f"- По категориям: {dict(by_cat)}",
        "",
        "## К созданию",
    ]
    for x in report["rows"][:60]:
        lines.append(
            f"- [{x['account']}/{x['category']}] {x['short']} — qty={x['qty']}, "
            f"{x['unit_price']} ₽"
        )
    if len(report["rows"]) > 60:
        lines.append(f"- … и ещё {len(report['rows'])-60}")
    OUT_MD.write_text("\n".join(lines), encoding="utf-8")
    print(f"Wrote {OUT_JSON}")
    print(f"Wrote {OUT_MD}")


def run_desc_on_prod(ssh, limit: int = 40) -> None:
    """Запуск desc-only батча для osvmc_ карточек через finalize-подобный JS на проде."""
    # Простой inline node: описания для equipment с attrs.osvmc_import без description_ai
    script = r'''
const path=require('path');
process.chdir('/var/www/asgard-crm');
require('dotenv').config({path:'/var/www/asgard-crm/.env'});
const {Pool}=require('pg');
const LIMIT=Number(process.env.DESC_LIMIT||40);
(async()=>{
  const pool=new Pool({host:'127.0.0.1',user:'asgard',password:'123456789',database:'asgard_crm'});
  const photo=require('/var/www/asgard-crm/src/services/market-card-photo');
  const apiKey=await photo.resolveApiKey(pool);
  const {rows}=await pool.query(`
    SELECT id, name, attrs, market_card_key
    FROM equipment
    WHERE deleted_at IS NULL AND attrs->>'osvmc_import'='true'
      AND coalesce(attrs->>'desc_source','')='template'
    ORDER BY id LIMIT $1
  `,[LIMIT]);
  let ok=0, fail=0, nocredit=false;
  const MODEL='google/gemini-2.5-flash-lite';
  const SYS=`Ты технический редактор каталога ТМЦ (инструмент, СИЗ, IT, высотное снаряжение).
По полному бухгалтерскому наименованию напиши описание карточки на русском.
Жёсткие требования:
- 3–7 предложений, не больше 800 символов;
- первая фраза: что это своими словами;
- извлеки из названия явные характеристики (модель, размер, материал, мощность);
- не выдумывай цифры, которых нет;
- без цен, без рекламы, без markdown.`;
  for (const e of rows){
    const full=(e.attrs&&e.attrs.full_name)||(e.attrs&&e.attrs.osv_name)||e.name;
    const short=e.name;
    try{
      const res=await fetch('https://routerai.ru/api/v1/chat/completions',{
        method:'POST',
        headers:{Authorization:'Bearer '+apiKey,'Content-Type':'application/json'},
        body:JSON.stringify({
          model:MODEL,
          messages:[
            {role:'system',content:SYS},
            {role:'user',content:`Полное наименование: ${full}\\nКороткое имя: ${short}`}
          ],
          temperature:0.3,max_tokens:600
        })
      });
      const text=await res.text();
      if(res.status===402||/no[_ ]?credit/i.test(text)){ nocredit=true; console.log('NO_CREDIT'); break; }
      let json={}; try{json=JSON.parse(text)}catch(_){}
      if(!res.ok) throw new Error(json.error?.message||('HTTP '+res.status));
      const desc=(json.choices?.[0]?.message?.content||'').trim();
      if(!desc) throw new Error('empty desc');
      await pool.query(
        `UPDATE equipment SET
           attrs = COALESCE(attrs,'{}'::jsonb) || jsonb_build_object(
             'desc_source','ai',
             'description_ai',$2::text,
             'description_ai_at', to_jsonb(NOW()),
             'description_ai_model','google/gemini-2.5-flash-lite'
           ),
           updated_at=NOW() WHERE id=$1`,
        [e.id,desc]
      );
      ok++;
      console.log('OK', e.id, short.slice(0,50));
    }catch(err){
      fail++;
      console.log('FAIL', e.id, String(err.message||err).slice(0,120));
    }
  }
  console.log(JSON.stringify({ok,fail,nocredit,batch:rows.length}));
  await pool.end();
})().catch(e=>{console.error(e);process.exit(1)});
'''
    remote = "/var/www/asgard-crm/tools/_osvmc_desc_once.js"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(script)
    _, out, err = ssh.exec_command(
        f"cd /var/www/asgard-crm && DESC_LIMIT={limit} node tools/_osvmc_desc_once.js",
        timeout=700,
    )
    print(out.read().decode("utf-8", "replace")[-3000:])
    e = err.read().decode("utf-8", "replace")
    if e.strip():
        print("STDERR:", e[:1500])


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--desc", action="store_true", help="После apply — генерить описания (без фото)")
    ap.add_argument("--desc-only", action="store_true", help="Только описания для уже созданных osvmc_")
    ap.add_argument("--desc-limit", type=int, default=50)
    args = ap.parse_args()
    if not args.apply and not args.dry_run and not args.desc_only:
        args.dry_run = True

    items = collect_candidates()
    print(f"Candidates after filter: {len(items)}")
    by_cat = Counter(x["category"] for x in items)
    by_acc = Counter(x["account"] for x in items)
    print("by_account", dict(by_acc))
    print("by_category", dict(by_cat))

    ssh = ssh_connect()
    try:
        if args.desc_only:
            run_desc_on_prod(ssh, limit=args.desc_limit)
            return 0

        crm = load_crm(ssh)
        index = build_index(crm)
        to_create, already = filter_missing(items, crm, index)
        print(f"Already in CRM: {len(already)}")
        print(f"To create: {len(to_create)}")
        write_report(items, to_create, already, {})

        if args.dry_run and not args.apply:
            print("Dry-run only. Add --apply to write prod.")
            return 0

        if not to_create:
            print("Nothing to create.")
            if args.desc:
                run_desc_on_prod(ssh, limit=args.desc_limit)
            return 0

        # батчами по 80 — один огромный DO $$ рискует таймаутом
        batch_size = 80
        all_sql_parts = []
        for i in range(0, len(to_create), batch_size):
            chunk = to_create[i : i + batch_size]
            # очередь AI не ставим: шаблон сразу; апгрейд только вручную --desc
            sql = build_sql(chunk, enqueue_desc=False)
            all_sql_parts.append(sql)
            sql_path = OUT_DIR / f"OSV-DURABLE-IMPORT.apply.{i // batch_size:02d}.sql"
            sql_path.write_text(sql, encoding="utf-8")
            remote = f"/tmp/osv_durable_import_{i // batch_size:02d}.sql"
            print(f"Apply batch {i // batch_size + 1}: {len(chunk)} rows → {remote}")
            with ssh.open_sftp() as sftp:
                with sftp.open(remote, "w") as f:
                    f.write(sql)
            _, out, err = ssh.exec_command(
                f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -v ON_ERROR_STOP=1 -f {remote}",
                timeout=600,
            )
            stdout = out.read().decode("utf-8", "replace")
            stderr = err.read().decode("utf-8", "replace")
            print(stdout[-800:] if stdout else "(no stdout)")
            if stderr.strip():
                print("APPLY STDERR:", stderr[:2500])
                if "ERROR" in stderr:
                    print("Stopping on SQL error")
                    return 1

        (OUT_DIR / "OSV-DURABLE-IMPORT.apply.sql").write_text(
            "\n\n".join(all_sql_parts), encoding="utf-8"
        )

        verify = ssh_psql(
            ssh,
            "SELECT count(*) FROM equipment WHERE attrs->>'osvmc_import'='true';",
            "v",
        ).strip()
        print(f"VERIFY osvmc_import rows: {verify}")

        if args.desc:
            # апгрейд шаблонных описаний через AI; при NO_CREDIT шаблон остаётся
            for round_i in range(15):
                left_s = ssh_psql(
                    ssh,
                    """
SELECT count(*) FROM equipment
WHERE deleted_at IS NULL AND attrs->>'osvmc_import'='true'
  AND coalesce(attrs->>'desc_source','')='template';
""",
                    "left",
                ).strip()
                try:
                    left = int(left_s)
                except Exception:
                    left = 0
                if left <= 0:
                    print("All descriptions upgraded or none template")
                    break
                batch = min(args.desc_limit, left)
                print(f"=== DESC upgrade round {round_i+1}: batch={batch} left={left} ===")
                run_desc_on_prod(ssh, limit=batch)
                left2 = ssh_psql(
                    ssh,
                    """
SELECT count(*) FROM equipment
WHERE deleted_at IS NULL AND attrs->>'osvmc_import'='true'
  AND coalesce(attrs->>'desc_source','')='template';
""",
                    "left2",
                ).strip()
                if left2 == left_s:
                    print("No desc progress (likely NO_CREDIT) — keep templates")
                    break

        final = ssh_psql(
            ssh,
            """
SELECT
  count(*) FILTER (WHERE attrs->>'osvmc_import'='true') AS imported,
  count(*) FILTER (WHERE attrs->>'osvmc_import'='true'
    AND NULLIF(btrim(attrs->>'description_ai'),'') IS NOT NULL) AS with_desc,
  count(*) FILTER (WHERE attrs->>'osvmc_import'='true' AND purchase_price>0) AS with_price,
  count(*) FILTER (WHERE attrs->>'osvmc_import'='true'
    AND coalesce(attrs->>'desc_source','')='template') AS desc_template,
  count(*) FILTER (WHERE attrs->>'osvmc_import'='true'
    AND coalesce(attrs->>'desc_source','')='ai') AS desc_ai
FROM equipment WHERE deleted_at IS NULL;
""",
            "final",
        )
        print("FINAL", final)
    finally:
        ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
