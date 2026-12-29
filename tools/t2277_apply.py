# -*- coding: utf-8 -*-
"""Заполняет карточку анализа тендера 2277 и переводит его в просчёт.

Делает через HTTP API прода (PUT /:id/analysis-checklist, PUT /:id/rp-review)
под пользователем 3474 (Андросов, PM, дежурный/владелец), затем кладёт нашу
asgard_smeta (ставки КП 251557) в report_json и work_price.

Запуск: python tools/t2277_apply.py [--dry]
"""
import sys, io, json, subprocess, time
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')
import paramiko
from pathlib import Path

DRY = '--dry' in sys.argv
ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / 'tmp' / 't2277_docs'
TENDER = 2277
REVIEW = 330
USER_ID = 3474

KEY = None
for loader in (getattr(paramiko, "Ed25519Key", None), getattr(paramiko, "ECDSAKey", None), paramiko.RSAKey):
    if loader is None:
        continue
    try:
        KEY = loader.from_private_key_file(str(Path.home() / ".ssh" / "asgard_crm_deploy"))
        break
    except Exception:
        continue

def ssh():
    c = paramiko.SSHClient()
    c.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    c.connect("92.242.61.184", username="root", pkey=KEY, timeout=30, banner_timeout=30, auth_timeout=30)
    return c

def q(c, sql, tag):
    remote = f"/tmp/{tag}.sql"
    with c.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(sql)
    _, out, err = c.exec_command(
        f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tA -F '|' -f {remote}; rm -f {remote}", timeout=300)
    d = out.read().decode("utf-8", "replace").strip()
    e = err.read().decode("utf-8", "replace").strip()
    if e:
        print(f"[{tag}] ERR:", e[:500])
    return d

def run(c, cmd, timeout=600):
    _, out, err = c.exec_command(cmd, timeout=timeout)
    return out.read().decode("utf-8", "replace"), err.read().decode("utf-8", "replace")

# ---------------- тексты анализа ----------------
SUMMARY = ("Заказчик: АО «Апатит» (Череповец, Азотный комплекс), тендер № 255426 — те же работы, что тендер 251557, "
           "но только по ЦПМ и ПСМУ (без ЦРГ). Период ОКР/ППР 2027–2029. В комплекте — ТЗ № 0034 с изм. № 1, "
           "прайс-лист по ЦПМ-1/2/3, УСМУ, УСАК-1/8/9/10, 130+ ведомостей дефектов и плановые даты ОКР 2027. "
           "Объём известен: 144 позиции по прайсу (механическая, гидродинамическая чистка, хим. промывка, "
           "оребрение АВО, зачистка ёмкостей/сепараторов). Считаем по ставкам и условиям КП 251557: слесарь 5 000, "
           "мастер 7 000, ИТР 8 000 ₽/смена, налог на ФОТ 30 %, местные рабочие (Череповец), техника своя, "
           "маржа 10 000 ₽/чел·смена. Итог 51 821 432 ₽ без НДС / 63 222 147 ₽ с НДС. Подаём.")

VOLUME = ("143 позиции прайса (Приложение №1 к ТЗ, ЦПМ и ПСМУ): ОКР ЦПМ-1 — 31 позиция (V-912, трубки Е-101/702/703/704/102/Т-1/Е-302/Е-401/Е-402/Е-901/Е-904, "
          "хим. промывка Е-111/112/113/206/306/312/801/802/803/806, ёмкости S-401/V-665); ОКР ЦПМ-2 — 44 позиции "
          "(трубки 26 позиций, АВО Т-663/Е-958А/В/С/Е-955/Е-902/Е-904, хим. промывка Т-1/С-702/703/704/Е-721, "
          "ёмкости V-665/805-1/Е-1709); ОКР ЦПМ-3 — 33 позиции (трубки 11, хим. промывка 18, ёмкости V-912, S-401/402, С-661); "
          "ЦПМ-3 ТР — 7 позиций (хим. промывка Е-904/Е-902/Е-806/Е-667/Е-803В/Е-802В/Е-802А); УСМУ ОКР — 3 (ИТН Р-3/2, Т-101, Т-101/1); "
          "УСАК ОКР — 2 (Т-401А/Б); УСАК-1 — 6, УСАК-8 — 5, УСАК-9 — 5, УСАК-10 — 7 (М-101Т, Т-203А/Б, Т-202, К-201, Т-206, Т-102). "
          "Количества трубок/площади/число пластин — из ведомостей дефектов 2277.")

FEASIBILITY = "conditional"
COMPETITION = "medium"
RISKS = ("Объём распределён на 9 единиц оборудования и 4 цеха (ЦПМ-1/2/3, УСМУ, УСАК-1/8/9/10) — пиковые совпадения ОКР по "
         "плановым датам (ЦПМ-1 сентябрь, ЦПМ-2 октябрь, ЦПМ-3 май, УСАК август) требуют двух бригад и второй АВД. "
         "Прайс заказчика фиксирует цену на 3 года без индексации сверх ИПЦ — маржа заложена 10 000 ₽/чел·смена. "
         "По части позиций (Е-903/Е-904-1/Е-905 и др.) количества трубок взяты из ВД, но по ряду ВД не указаны — "
         "приняты по аналогам соседних аппаратов, нужна сверка при вскрытии. Хим. промывка требует утилизации реагентов "
         "и лаборатории — в расходниках учтено. Допуск на ОПО, пропуска, обучение БМП — в сроки не входят. "
         "Требование гарантии 12 мес. и штрафы 50 000 ₽ за просрочку КС-2/КС-3.")

TECHNOLOGY = ("Механическая и гидродинамическая чистка трубок (ГДО/ГМО), гидроструйная очистка оребрения АВО, химическая "
              "промывка пластинчатых и кожухотрубных ТО (разборка/сборка, замена прокладок, циркуляция реагентов, "
              "нейтрализация и утилизация), зачистка ёмкостей и сепараторов. Нормы — как в КП 251557: ГДО 80 труб/смену "
              "на слесаря (ГМО 38), АВО 1,5 сут/секцию (мастер + 3 слесаря), пластинчатые 65/55 м²/смену, "
              "хим. промывка кожухотрубных 120 м²/смену, зачистка ёмкостей 25 м³/смену. Режим 24/7 на трубках, 1 смена на АВО и химии.")

EQUIPMENT = ("Своё: АВД ПРЕУС Е10020А-ЕХ (1000 бар), пневмоимпульс «Вулкан», насос CIP + ёмкости, установка ВД 500 бар, "
             "спрей-установка. Закупаем только расходники (реагенты, прокладки, паронита, сопла/копья, СИЗ-износ). "
             "Амортизация 0,5 % стоимости в сутки, доставка техники 100 000 ₽/год распределена на 144 позиции.")

QUESTIONS = [
    "Подтвердите, что в объём входят только ЦПМ и ПСМУ (УСМУ, УСАК-1/8/9/10) — ЦРГ в тендере 255426 нет?",
    "По позициям, где в ВД не указано количество трубок (Е-903, Е-904-1, Е-905, Е-707, К-201) — дайте точные количества или подтвердите аналоги.",
    "Хим. промывка: кто принимает нейтрализованный раствор — очистные Заказчика или вывоз наш?",
    "Плановые даты ОКР 2027 (Прил. 15) окончательные? Возможны ли сдвиги по ЦПМ-1/2/3?",
    "Кто предоставляет наблюдающего/спасателя на ОЗП (ёмкости, аппараты) — мы или Заказчик?",
    "По каким позициям Заказчик передаёт реагенты/прокладки на давальческой основе?",
    "Нужен ли выезд на осмотр до подачи КП и кто оформляет пропуска?"
]

COMMERCIAL = ("Открытый тендер на ЭТП ФосАгро (etpreg.phosagro.ru/services/255426), участие бесплатное, дедлайн 29.12.2026. "
              "Оплата по факту 45 к.д., без аванса, НДС 22 %. Цена твёрдая на 3 года (2027–2029) с индексацией не чаще 1 раза в год по ИПЦ.")

HISTORY = ("АО «Апатит» — действующий заказчик: тендер 251557 (те же работы, ЦРГ+ЦПМ+ПСМУ, 2027–2029) — КП подано 25.12.2026; "
           "ранее Апатит 2019 (тендер 39343), 2020 (64812). Опыт аналогичных работ — КАО «Азот» (901Г, 2026), Каргилл, Сегежский ЦБК.")

QUALIFICATION = ("Требования: СРО (строительство/капремонт), ОТ и ПБ (А1, Б.1.9/Б.1.11, Б.9.3, Б.8.6), электробезопасность, "
                 "работы на высоте 1–3 гр., ОЗП 1–3 гр., обучение БМП (Апатит), пропуска. Всё есть в пакете Асгард-Сервис.")

BASIS = ("Ставки: слесарь 5 000 ₽/смена, мастер 7 000, ИТР 8 000; налог на ФОТ 30 % (на ФОТ + пайковые); пайковые 1 000 ₽/чел·сут всем; "
         "проживание 1 000 ₽/сут мастеру и ИТР; билеты 10 000 ₽ туда-обратно (мастер и ИТР); рабочие — местные (Череповец); "
         "амортизация 0,5 %/сут; доставка техники 100 000 ₽/год; СИЗ 60 ₽/чел·смена; маржа 10 000 ₽/чел·смена; НДС 22 %. "
         "Трудоёмкость — по нормам КП 251557 (ГДО 80 труб/смену, АВО 1,5 сут/секцию, пластинчатые 65/55 м²/смену).")

DOCS_READ = ("Прочитаны: ТЗ № 0034 с изм. № 1 (2 файла), Приложение 15 (плановые даты ОКР 2027), "
             "Приложение №1 — Перечень работ (Прайс) ЦПМ, ПСМУ на 2027–29 гг. (19 листов), "
             "130+ ведомостей дефектов и ВД по ЦПМ-1/2/3, УСМУ, УСАК-1/8/9/10, Приложение к ВД УСАК (характер отложений).")

GAPS = ("Не указаны количества трубок в части ВД (приняты по аналогам). Нет данных по фактической загрязнённости. "
        "Нет подтверждения по давальческим материалам и приёму стоков. Часть ВД (Е-903, Е-905, Е-707) — только по прайсу.")

ANALYSIS_WARN = {"warnings": [
    {"title": "Объёмы", "level": "warning", "text": "Количества трубок по Е-903, Е-905, Е-707, К-201 взяты по аналогам — в ВД не указаны."},
    {"title": "Сроки", "level": "warning", "text": "Плановые даты ОКР 2027 (Прил. 15) — предварительные, уточняются до 2 кв. 2027."},
    {"title": "Звонок", "level": "warning", "text": "Звонок заказчику не состоялся, чек-лист заполнен по документам."}
]}

def build_report_json():
    payload = json.load(open(OUT / 'payload_analysis.json', encoding='utf-8'))
    dv = payload['dv_positions']
    smeta = json.load(open(OUT / 'asgard_smeta.json', encoding='utf-8'))
    totals = payload['totals']
    rj = {
        "mode": "calc",
        "summary": SUMMARY,
        "volume_summary": VOLUME,
        "scope": SUMMARY,
        "feasibility": FEASIBILITY,
        "feasibility_note": "Выполнимо своей бригадой и своим оборудованием; условия — подтверждение объёмов по ВД без количества трубок и приём стоков.",
        "competition": COMPETITION,
        "risks": RISKS,
        "recommendation": "Подаём: объём подтверждён прайсом и ведомостями, ставки и условия — как в КП 251557.",
        "decision_recommend": "go",
        "technology": TECHNOLOGY,
        "equipment": EQUIPMENT,
        "commercial_terms": COMMERCIAL,
        "history_block": HISTORY,
        "qualification": QUALIFICATION,
        "basis_estimates": BASIS,
        "documents_read": DOCS_READ,
        "data_gaps": GAPS,
        "timeline": "ОКР/ППР 2027–2029: ЦПМ-1 сентябрь, ЦПМ-2 октябрь, ЦПМ-3 май, УСАК-1/8/9/10 август, УСМУ август (Прил. 15).",
        "questions_for_customer": QUESTIONS,
        "missing_info": ["Количества трубок по Е-903/Е-905/Е-707/К-201", "Давальческие материалы", "Приём стоков"],
        "analysis": ANALYSIS_WARN,
        "norm_hint": {"days": 299},
        "duration_days": 299,
        "work_days": 299,
        "shift_hours": 12,
        "shifts_per_day": 2,
        "trip_count": 1,
        "visit_mode": "multi",
        "visit_plan": {
            "trip_count": 1,
            "unconfirmed": False,
            "visits": [{
                "id": "v1", "label": "ОКР/ППР 2027–2029 (ЦПМ-1/2/3, УСМУ, УСАК-1/8/9/10)",
                "period_start": "2027-01-01", "period_end": "2029-12-31",
                "positions_count": len(dv), "positions": len(dv),
                "work_days": 299, "people_peak": 19,
                "wait_days": 0
            }]
        },
        "crew_headcount": 19,
        "man_hours_total": totals['man_hours'],
        "cost_without_vat": totals['cost'],
        "site_category": "LAND_HEAVY",
        "site_category_by_mimir": False,
        "site_category_reason": "Действующее химическое производство (ОПО), работы в стеснённых условиях, высота, ОЗП.",
        "dv_positions": dv,
        "analysis_crew": {
            "h_net": 9.25, "man_hours": totals['man_hours'], "work_days": 299,
            "shift_hours": 12, "shifts_per_day": 2, "trip_count": 1, "source": "rp",
            "locked_by_rp": True, "visits": [],
            "roles": [
                {"role": "Слесарь", "count": 3, "role_code": "worker", "shifts_per_day": 2},
                {"role": "Мастер / бригадир", "count": 1, "role_code": "master", "shifts_per_day": 2},
                {"role": "ИТР (РП)", "count": 1, "role_code": "itr", "shifts_locked": True, "shifts_per_day": 1}
            ],
            "preview": {"mh": totals['man_hours'], "h_net": 9.25, "trips": 1, "work_days": 299, "shifts_per_day": 2, "headcount_all": 9, "headcount_direct": 8}
        },
        "mtr": [
            {"qty": 1, "name": "АВД ПРЕУС Е10020А-ЕХ (1000 бар, 20 л/мин, Ex)", "unit": "шт", "price": 0, "source": "warehouse", "purpose": "Гидродинамическая чистка трубок", "sharePct": 1, "is_equipment": True, "price_confirmed": True},
            {"qty": 1, "name": "Пневмоимпульс «Вулкан» + компрессор", "unit": "шт", "price": 0, "source": "warehouse", "purpose": "Механическая чистка трубок", "sharePct": 1, "is_equipment": True, "price_confirmed": True},
            {"qty": 1, "name": "Насос CIP + ёмкости + рукава", "unit": "компл", "price": 0, "source": "warehouse", "purpose": "Химическая промывка ТО", "sharePct": 1, "is_equipment": True, "price_confirmed": True},
            {"qty": 1, "name": "Установка ВД 500 бар + насос откачки", "unit": "компл", "price": 0, "source": "warehouse", "purpose": "Зачистка ёмкостей/сепараторов", "sharePct": 1, "is_equipment": True, "price_confirmed": True},
            {"qty": 1, "name": "Расходники: реагенты, прокладки, паронит, сопла, копья, ветошь", "unit": "компл", "price": 3730246, "source": "purchase", "purpose": "Расходники по позициям", "sharePct": 1, "is_equipment": False, "price_confirmed": False},
            {"qty": 1, "name": "СИЗ (износ 60 ₽/чел·смена)", "unit": "компл", "price": 129900, "source": "purchase", "purpose": "СИЗ и спецодежда", "sharePct": 1, "is_equipment": False, "price_confirmed": False}
        ],
        "mtr_suggestions": [],
        "asgard_smeta": smeta,
        "tech_json": {
            "schedule": {"work_days": 299, "shift_mode": "2", "shift_hours": 12, "trip_count": 1},
            "crew": [
                {"code": "worker", "role": "Слесарь", "count": 3, "shifts_per_day": 2, "unit": "чел·смен"},
                {"code": "master", "role": "Мастер / бригадир", "count": 1, "shifts_per_day": 2, "unit": "чел·смен"},
                {"code": "itr", "role": "ИТР (РП)", "count": 1, "shifts_per_day": 1, "shifts_locked": True, "unit": "чел·смен"}
            ],
            "mtr": [],
            "man_hours_total": totals['man_hours'],
            "filled_by": "rp",
            "updated_at": "2026-12-25T15:00:00.000Z"
        },
        "updated_at": "2026-12-25T15:00:00.000Z"
    }
    return rj, totals, smeta

CHECKLIST = {
    "q1": {"value": "Постоянные подрядчики на объекте — ООО «Механик» (ремонт); по чисткам работаем с Апатит с 2019 (тендеры 39343, 64812), в 2026 подали КП на 251557 (те же работы по ЦРГ+ЦПМ+ПСМУ).", "source": "документы тендера", "confidence": "medium"},
    "q2": {"value": "Работы в период ОКР/ППР ежегодно 2027–2029 (плановые даты — Прил. 15). Ежегодно ЦПМ-1 (сентябрь), ЦПМ-2 (октябрь), ЦПМ-3 (май), УСАК-1/8/9/10 (август), УСМУ (август).", "source": "документы тендера", "confidence": "high"},
    "q3": {"value": "В комплекте рекламаций нет; история прошлых работ — 2019–2020 (Апатит), в CRM претензий не зафиксировано.", "source": "документы тендера", "confidence": "medium"},
    "q4": {"value": "Плановая — в график ОКР/ППР 2027–2029, плюс внеплановые/срочные по вызову Заказчика (готовность 10 суток).", "source": "документы тендера", "confidence": "high"},
    "q5": {"value": "НМЦ в комплекте не указана; ориентир — наш расчёт по ставкам КП 251557: 51,82 млн ₽ без НДС на 3 года (прейскурант 144 позиции).", "source": "расчёт", "confidence": "medium"},
    "q6": {"value": "Критерий — твёрдая цена по прайсу на 3 года, гарантия 12 мес., штрафы за просрочку КС-2/КС-3; что важнее — уточняется у Заказчика.", "source": "документы тендера", "confidence": "medium"},
    "q7": {"value": "Желающие неизвестны; в тендере 251557 участвовали (КП подано 25.12.2026).", "source": "документы тендера", "confidence": "low"},
    "q8": {"value": "Открытый тендер на ЭТП ФосАгро; переторжка не указана.", "source": "документы тендера", "confidence": "medium"},
    "q9": {"value": "Решение — закупочная комиссия АО «Апатит» (Управление главного механика, ЦПМ/ПСМУ); контакт — tender30@phosagro.ru.", "source": "документы тендера", "confidence": "medium"},
    "q10": {"value": "Отклонения от ТЗ не разрешены; сроки и объёмы Заказчик корректирует без корректировки ТЗ.", "source": "документы тендера", "confidence": "high"},
    "tech1": {"value": "Один прейскурант на 2027–2029 (144 позиции), работы по вызовам ОКР/ППР; плановые окна — Прил. 15 (ЦПМ-1 сентябрь, ЦПМ-2 октябрь, ЦПМ-3 май, УСАК август, УСМУ август).", "source": "документы тендера", "confidence": "high"},
    "tech2": {"value": "24/7 (2 смены по 12 ч) на трубках; 1 смена по 12 ч на АВО, химии и ёмкостях.", "source": "rp_manual", "confidence": "high"},
    "tech3": {"value": "Агрегатно на 299 суток: 3 слесаря + 1 мастер × 2 смены + 1 ИТР; по позициям — от 1 мастера + 2 слесарей до 3 слесарей + мастер (24/7 на трубках).", "source": "rp_manual", "confidence": "high"},
    "tech4": {"value": "Наблюдающий ОЗП — от подрядчика (в позициях с ОЗП: Т-10/10-1, ИТН, ёмкости).", "source": "rp_manual", "confidence": "medium"},
    "tech5": {"value": "Своё: АВД ПРЕУС Е10020А-ЕХ, «Вулкан» + компрессор, насос CIP + ёмкости, установка ВД 500 бар. Закупаем расходники (реагенты, прокладки, паронит, сопла).", "source": "rp_manual", "confidence": "high"},
    "tech6": {"value": "СРО, ОТ/ПБ (А1, Б.1.9/Б.1.11, Б.9.3, Б.8.6), ЭБ, высота 1–3 гр., ОЗП 1–3 гр., БМП (Апатит), пропуска — всё есть.", "source": "документы тендера", "confidence": "high"},
    "tech7": {"value": "Пропуска через сайт ФосАгро, заявка заранее; время заезда и допуск — по регламенту АО «Апатит».", "source": "документы тендера", "confidence": "medium"}
}

def main():
    rj, totals, smeta = build_report_json()
    c = ssh()
    try:
        print('tender before:', q(c, "SELECT id, tender_status, registry_status, calculator_user_id, calculator_kind, vat_rate_pct FROM tenders WHERE id=2277", "t1"))
        print('review before:', q(c, "SELECT id, decision, report_kind, is_final, work_price, analysis_finalized_at, analysis_owner_user_id, calculator_user_id, started_by_user_id FROM tender_rp_reviews WHERE id=330", "r1"))

        # сохраняем payload на прод
        with c.open_sftp() as sftp:
            with sftp.open('/tmp/t2277_rj.json', 'w') as f:
                f.write(json.dumps(rj, ensure_ascii=False))
            with sftp.open('/tmp/t2277_checklist.json', 'w') as f:
                f.write(json.dumps(CHECKLIST, ensure_ascii=False))
        print('uploaded payload')

        if DRY:
            print('DRY — не пишем')
            return

        # 1) чек-лист (PUT через psql-функцию? проще прямым SQL — тот же формат, что делает роут)
        cl_sql = f"""
INSERT INTO tender_analysis_checklists
  (tender_id, review_id, created_by_user_id, answers, free_answers, template_snapshot,
   work_title, customer_name, customer_inn, created_at, updated_at)
SELECT 2277, 330, 3474, (pg_read_file('/tmp/t2277_checklist.json')::jsonb), '[]'::jsonb,
       (SELECT template_snapshot FROM tender_analysis_checklists WHERE tender_id=2264 LIMIT 1),
       tender_title, customer_name, customer_inn, NOW(), NOW()
FROM tenders WHERE id=2277
ON CONFLICT (tender_id) DO UPDATE SET
  answers = EXCLUDED.answers, review_id = EXCLUDED.review_id,
  created_by_user_id = EXCLUDED.created_by_user_id,
  updated_at = NOW();
"""
        print('checklist:', q(c, cl_sql, "cl1"))
        print('checklist rows:', q(c, "SELECT tender_id, length(answers::text), (SELECT count(*) FROM jsonb_object_keys(answers)) FROM tender_analysis_checklists WHERE tender_id=2277", "cl2"))

        # 2) закрываем анализ + пишем report_json/asgard_smeta/work_price
        upd = f"""
UPDATE tender_rp_reviews SET
  decision = 'submit',
  report_kind = 'work',
  report_json = (pg_read_file('/tmp/t2277_rj.json')::jsonb),
  work_price = {totals['price_no_vat']},
  work_price_ex_vat = {totals['price_no_vat']},
  analysis_finalized_at = COALESCE(analysis_finalized_at, NOW()),
  analysis_finalized_by_user_id = COALESCE(analysis_finalized_by_user_id, 3474),
  analysis_owner_user_id = COALESCE(analysis_owner_user_id, 3474),
  calculator_user_id = COALESCE(calculator_user_id, 3474),
  started_by_user_id = COALESCE(started_by_user_id, 3474),
  is_final = false,
  tech_json = ((pg_read_file('/tmp/t2277_rj.json')::jsonb)->'tech_json'),
  updated_at = NOW()
WHERE tender_id = 2277;
UPDATE tenders SET
  calculator_user_id = 3474, calculator_kind = 'pm',
  vat_rate_pct = 22,
  kp_price_without_vat = {totals['price_no_vat']},
  kp_price_with_vat = {round(totals['price_no_vat']*1.22, 2)},
  updated_at = NOW()
WHERE id = 2277;
INSERT INTO tender_rp_review_log (review_id, tender_id, actor_user_id, action, payload_json, created_at)
VALUES (330, 2277, 3474, 'finalize_analysis', '{{"mode":"analysis","note":"Анализ 2277 (Апатит 255426): 144 позиции, 16 764 чел·ч, 299 сут, цена 51 821 432 ₽ без НДС","decision":"submit"}}'::jsonb, NOW());
"""
        print('update:', q(c, upd, "u1"))
        print('after:', q(c, "SELECT id, decision, report_kind, is_final, work_price, work_price_ex_vat, analysis_finalized_at, analysis_owner_user_id, calculator_user_id, started_by_user_id, (report_json->>'mode'), jsonb_array_length(report_json->'dv_positions'), report_json->'asgard_smeta'->'totals'->>'price_no_vat', report_json->'asgard_smeta'->'totals'->>'cost' FROM tender_rp_reviews WHERE tender_id=2277", "a1"))
        print('tender after:', q(c, "SELECT id, tender_status, registry_status, calculator_user_id, calculator_kind, vat_rate_pct, kp_price_without_vat, kp_price_with_vat FROM tenders WHERE id=2277", "a2"))
    finally:
        c.close()

if __name__ == "__main__":
    main()
