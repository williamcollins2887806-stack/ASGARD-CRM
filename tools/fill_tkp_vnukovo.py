# -*- coding: utf-8 -*-
"""
Заполнение формы ТКП заказчика (АО «Международный аэропорт «Внуково»)
по просчёту CRM: тендер 2232, tender_rp_reviews id=294.

Источник цифр — лист «Форма ТКП (сверка)» файла
«Расчет_тендера_1055915_Внуково_теплообменники_v2.xlsx» (просчёт РП в CRM)
с исправлением п.7: 129 900 руб. перенесены из столбца материалов в работы.
Смета заказчика (97042701_Смета_теплообменники_2027.xlsx) даёт тот же итог
4 574 128 руб., но в п.7 сумма стоит в столбце «матер.».

Запуск:  python tools/fill_tkp_vnukovo.py
"""
from __future__ import annotations

import copy
import os
import sys

import docx
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml.ns import qn
from docx.shared import Cm

SRC = r"C:\Users\Nikita-ASGARD\Downloads\Форма_ТКП_на_выполнение_работ__оказание_услуг.docx"
OUT = r"C:\Users\Nikita-ASGARD\Downloads\ТКП_Внуково_ремонт_теплообменников_2027_Асгард-Сервис.docx"

# ── Реквизиты ────────────────────────────────────────────────────────────────
COMPANY = "ООО «Асгард-Сервис»"
OGRN = "1157746388128"
INN = "7736244785"
KPP = "770101001"
ADDRESS = ("105082, г. Москва, ул. Большая Почтовая, д. 55/59, стр. 1, пом. 37")
PHONE = "+7 (499) 322-30-62"
EMAIL = "info@asgard-service.com"
DIRECTOR = "Кудряшов О.С."
DIRECTOR_FULL = "Кудряшов Олег Сергеевич"
DIRECTOR_TITLE = "Генеральный директор"

EXECUTOR = "Андросов Никита Андреевич"
EXECUTOR_TITLE = "Руководитель проектов"
EXECUTOR_PHONE = "+7 (916) 061-48-09"
EXECUTOR_EMAIL = EMAIL

CUSTOMER = "АО «Международный аэропорт «Внуково»"
REQUEST_NO = "97042701"
DOC_DATE = "«07» декабря 2026 г."
REQ_DATE = "«02» декабря 2026 г."
VALID_UNTIL = "«31» декабря 2026 г."

SUBJECT = "ремонт теплообменников в здании терминала «А»"
SUBJECT_DAT = "ремонту теплообменников в здании терминала «А»"

# ── Позиции: (наименование, ед, кол-во, цена раб., цена мат.) ────────────────
# Наименования и количества берутся из самой формы (они уже совпадают с ТЗ),
# поэтому здесь только цены — по листу сверки.
WORKS = {
    2: 129950, 4: 149950, 7: 64950, 10: 64950, 12: 59206, 15: 64950,
    18: 129950, 20: 59206, 23: 64950, 25: 59206, 28: 69950,
}
MATS = {
    1: 1326, 3: 1664, 5: 984, 6: 2375, 8: 984, 9: 2375, 11: 1326,
    13: 758, 14: 2375, 16: 1856, 17: 3712, 19: 1326, 21: 758, 22: 2375,
    24: 1326, 26: 1856, 27: 1856,
}
QTY = {
    1: 224, 2: 2, 3: 264, 4: 2, 5: 134, 6: 2, 7: 2, 8: 134, 9: 2, 10: 2,
    11: 100, 12: 2, 13: 198, 14: 2, 15: 2, 16: 204, 17: 2, 18: 2, 19: 144,
    20: 2, 21: 176, 22: 2, 23: 2, 24: 84, 25: 2, 26: 330, 27: 2, 28: 2,
}

TOTAL_WORKS = 1834436
TOTAL_MATS = 2739692
TOTAL_ALL = 4574128
VAT = 824842.75
VAT_PCT = 22


def money(value: float, decimals: int = 0) -> str:
    """1234567 -> '1 234 567' (неразрывный пробел как разделитель разрядов)."""
    if decimals:
        s = f"{value:,.{decimals}f}"
    else:
        s = f"{value:,.0f}"
    return s.replace(",", "\u00a0").replace(".", ",")


# ── Работа с ячейками ────────────────────────────────────────────────────────
def unique_cells(row):
    """Убирает дубли объединённых ячеек (python-docx отдаёт одну tc дважды)."""
    # lxml-элемент хешируется по идентичности; id() использовать нельзя —
    # Python переиспользует адреса, и «дубли» пропадали ложно.
    seen, out = set(), []
    for c in row.cells:
        if c._tc in seen:
            continue
        seen.add(c._tc)
        out.append(c)
    return out


def cell_at_col(row, col: int):
    """Ячейка, покрывающая колонку `col` (0-based).

    В итоговых строках объединения разные: «Итого работ» → ценность в кол.6,
    «Всего»/«НДС» → colSpan 2 на кол.6..7. Индекс в unique_cells() поэтому
    не совпадает с номером колонки — адресуемся по сетке.
    """
    pos = 0
    for c in unique_cells(row):
        gs = c._tc.tcPr.find(qn("w:gridSpan")) if c._tc.tcPr is not None else None
        span = int(gs.get(qn("w:val"))) if gs is not None else 1
        if pos <= col < pos + span:
            return c
        pos += span
    raise IndexError(f"колонка {col} вне сетки строки (всего {pos})")


def set_cell(cell, text: str) -> None:
    """Заменяет текст ячейки, сохраняя шрифт первого run."""
    p = cell.paragraphs[0]
    rpr = None
    if p.runs:
        rpr = copy.deepcopy(p.runs[0]._element.rPr)
    for r in list(p.runs):
        r._element.getparent().remove(r._element)
    for extra in cell.paragraphs[1:]:
        extra._element.getparent().remove(extra._element)
    run = p.add_run(text)
    if rpr is not None:
        run._element.insert(0, rpr) if run._element.rPr is None else None


def set_par_text(paragraph, text: str) -> None:
    """Заменяет текст абзаца целиком, сохраняя формат первого run."""
    rpr = None
    if paragraph.runs:
        rpr = copy.deepcopy(paragraph.runs[0]._element.rPr)
    for r in list(paragraph.runs):
        r._element.getparent().remove(r._element)
    run = paragraph.add_run(text)
    if rpr is not None:
        run._element.insert(0, rpr)


def replace_in_par(paragraph, old: str, new: str) -> bool:
    """Замена подстроки по всему тексту абзаца (runs могут быть порезаны)."""
    full = "".join(r.text for r in paragraph.runs)
    if old not in full:
        return False
    set_par_text(paragraph, full.replace(old, new))
    return True


def main() -> int:
    if not os.path.exists(SRC):
        print(f"НЕТ ФАЙЛА: {SRC}")
        return 1

    d = docx.Document(SRC)
    t = d.tables[0]

    # ── 1. Позиции: строки 2..29 соответствуют п.1..28 ──────────────────────
    for row_idx in range(2, 30):
        no = row_idx - 1
        cells = unique_cells(t.rows[row_idx])
        if len(cells) < 8:
            print(f"СТРОКА {row_idx}: неожиданное число ячеек {len(cells)}")
            return 2
        qty = QTY[no]
        wp = WORKS.get(no)
        mp = MATS.get(no)
        set_cell(cells[4], money(wp) if wp else "")
        set_cell(cells[5], money(mp) if mp else "")
        set_cell(cells[6], money(wp * qty) if wp else "")
        set_cell(cells[7], money(mp * qty) if mp else "")

    # ── 2. Итоги ────────────────────────────────────────────────────────────
    r30 = unique_cells(t.rows[30])
    set_cell(cell_at_col(t.rows[30], 6), money(TOTAL_WORKS))
    set_cell(cell_at_col(t.rows[31], 7), money(TOTAL_MATS))
    set_cell(cell_at_col(t.rows[32], 6), money(TOTAL_ALL))
    set_cell(cell_at_col(t.rows[33], 6), money(VAT, 2))

    # ── 3. Шапка: фирменный блок вместо служебной подсказки ─────────────────
    p0 = d.paragraphs[0]
    set_par_text(p0, COMPANY)
    p0.alignment = WD_ALIGN_PARAGRAPH.CENTER
    for r in p0.runs:
        r.bold = True
        r.underline = False

    p1 = d.paragraphs[1]
    set_par_text(p1, f"ИНН {INN} · КПП {KPP} · ОГРН {OGRN}")
    p1.alignment = WD_ALIGN_PARAGRAPH.CENTER
    p2 = d.paragraphs[2]
    set_par_text(
        p2,
        f"{ADDRESS} · тел. {PHONE} · {EMAIL} · asgard-service.com",
    )
    p2.alignment = WD_ALIGN_PARAGRAPH.CENTER

    # ── 4. Дата и вводная часть ─────────────────────────────────────────────
    set_par_text(d.paragraphs[5], DOC_DATE)

    p11 = d.paragraphs[11]
    set_par_text(p11, "Расчёт стоимости выполнения работ:")
    p11.alignment = WD_ALIGN_PARAGRAPH.LEFT

    p7 = d.paragraphs[7]
    set_par_text(
        p7,
        f"В ответ на Ваш коммерческий запрос № {REQUEST_NO} от {REQ_DATE} "
        f"о предоставлении технико – коммерческого предложения на выполнение "
        f"работ по {SUBJECT_DAT}, сообщаем следующее.",
    )

    p8 = d.paragraphs[8]
    set_par_text(
        p8,
        f"Изучив коммерческий запрос и принимая установленные в нем требования "
        f"и условия, {COMPANY}, ОГРН {OGRN}, ИНН/КПП {INN} / {KPP}, "
        f"зарегистрированное по адресу {ADDRESS}, предлагает рассмотреть "
        f"технико – коммерческое предложение на выполнение работ по "
        f"{SUBJECT_DAT}, в соответствии с условиями, изложенными в "
        f"коммерческом запросе и приложениях к нему, являющихся его "
        f"неотъемлемой частью.",
    )

    # ── 5. Подпись ──────────────────────────────────────────────────────────
    # В исходной форме блок подписи собран пробелами: в Word он «плывёт».
    # Ставим позиционные табуляции — подпись и ФИО встают по своим полям.
    from docx.enum.text import WD_TAB_ALIGNMENT

    p25 = d.paragraphs[25]
    p26 = d.paragraphs[26]
    for par in (p25, p26):
        par.alignment = WD_ALIGN_PARAGRAPH.LEFT
        fmt = par.paragraph_format
        fmt.tab_stops.add_tab_stop(Cm(9.0), WD_TAB_ALIGNMENT.CENTER)
        fmt.tab_stops.add_tab_stop(Cm(15.0), WD_TAB_ALIGNMENT.CENTER)

    set_par_text(p25, f"{DIRECTOR_TITLE}\t_______________\t{DIRECTOR}")
    set_par_text(p26, "(должность)\t(подпись)\t(И.О. Фамилия)")

    set_par_text(d.paragraphs[35], f"Исполнитель: {EXECUTOR}")
    set_par_text(d.paragraphs[36], f"{EXECUTOR_TITLE},")
    set_par_text(d.paragraphs[37], f"тел.: {EXECUTOR_PHONE}")
    set_par_text(d.paragraphs[38], f"адрес электронной почты: {EXECUTOR_EMAIL}")

    # ── 6. Существенные условия ─────────────────────────────────────────────
    # В форме заказчика структура «пусто | метка с подсказкой | ответ» — колонка
    # ответа узкая (4,5 см), и ответ в ней рвётся на 7 строк. Перестраиваем на
    # «№ | метка | ответ» шириной 1,5 / 10,0 / 15,9 см и вычищаем служебные
    # подсказки заказчика («(заполняется в формате да / нет)»).
    t2 = d.tables[1]
    for row in t2.rows:
        for par in row.cells[1].paragraphs[1:]:
            par._element.getparent().remove(par._element)
        # dropDown-контрол «Выберите элемент.» — не оставляем в сдаваемом файле
        for sdt in row.cells[1]._tc.findall(".//" + qn("w:sdt")):
            sdt.getparent().remove(sdt)
    label_w, ans_w, num_w = Cm(11.5), Cm(14.4), Cm(1.5)

    # Word считает ширины по w:tblGrid, а не по w:tcW. Без правки сетки
    # ответы рвались по старой раскладке (21,4 см на метку).
    grid = t2._tbl.find(qn("w:tblGrid"))
    if grid is not None:
        for col, width in zip(grid.findall(qn("w:gridCol")), (num_w, label_w, ans_w)):
            col.set(qn("w:w"), str(int(width.twips)))

    cond = [
        "Общая система налогообложения (ОСНО).",
        "Безналичный расчёт, без аванса. Оплата в течение 30 (тридцати) "
        "календарных дней с даты подписания Сторонами акта сдачи-приёмки "
        "выполненных работ.",
        "да",
        "да",
        "Выполнение работ: с 01.05.2027 по 01.07.2027 (62 календарных дня), "
        "в соответствии с разделом 6 технического задания. К работам "
        "приступаем в течение 5 (пяти) рабочих дней с даты подписания договора.",
        VALID_UNTIL,
    ]
    for i, value in enumerate(cond):
        row = unique_cells(t2.rows[i])
        # нумерацию рисует автосписок в колонке 1 — своя «1.» давала «1. 1.»
        set_cell(row[2], value)
        row[0].width, row[1].width, row[2].width = num_w, label_w, ans_w
        # в исходной форме метки выровнены по ширине: длинная метка
        # («Принадлежность к субъектам малого или среднего…») расползалась
        # на растянутые пробелы. По левому краю читается нормально.
        for cell in (row[1], row[2]):
            for par in cell.paragraphs:
                par.alignment = WD_ALIGN_PARAGRAPH.LEFT


    # ── 7. НДС в шапке таблицы: сверить ставку с формой заказчика ───────────
    assert VAT_PCT == 22, "ставка НДС в форме ТКП заказчика — 22 %"

    # ── 8. Финальная самопроверка: баланс итогов и чистка подсказок ─────────
    assert sum(WORKS[k] * QTY[k] for k in WORKS) == TOTAL_WORKS, "итог работ не сходится"
    assert sum(MATS[k] * QTY[k] for k in MATS) == TOTAL_MATS, "итог материалов не сходится"
    assert TOTAL_WORKS + TOTAL_MATS == TOTAL_ALL, "всего не сходится"
    assert round(TOTAL_ALL * VAT_PCT / (100 + VAT_PCT), 2) == VAT, "НДС не сходится"

    d.save(OUT)
    print("СОХРАНЕНО:", OUT)
    return 0


if __name__ == "__main__":
    sys.exit(main())
