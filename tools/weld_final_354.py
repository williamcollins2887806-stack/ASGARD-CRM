# -*- coding: utf-8 -*-
"""Финальный прогон кейса ГНШ #354 через калькулятор (Excel COM)."""
from __future__ import annotations

import shutil
from pathlib import Path

import win32com.client as win32

SRC = Path(r"C:\Users\Nikita-ASGARD\Desktop\Калькулятор_сварки_ASGARD.xlsx")
TMP = Path(r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tmp\weld_final_354.xlsx")
CONTRACT_NO_VAT = 176_217_421


def main():
    shutil.copy2(SRC, TMP)
    ex = win32.dynamic.Dispatch("Excel.Application")
    ex.Visible = False
    ex.DisplayAlerts = False
    wb = ex.Workbooks.Open(str(TMP))
    ws = wb.Worksheets("1. Ввод")
    wr = wb.Worksheets("2. Отчёт")
    wn = wb.Worksheets("3. Нормы и ставки")
    ws.Unprotect()
    wn.Unprotect()

    ws.Range("C5").Value = "Трубная доска"
    ws.Range("C6").Value = "Углеродистая сталь"
    ws.Range("C7").Value = "Нижнее"
    ws.Range("C8").Value = "Стеснённый / ОЗП"
    ws.Range("C11").Value = "Трубный пучок"
    ws.Range("C12").Value = 1700
    ws.Range("C13").Value = 51
    ws.Range("C14").Value = 3.5
    ws.Range("C15").Value = 2
    ws.Range("C21").Value = "Ручная (РД / MMA)"
    ws.Range("C24").Value = "В деньгах"
    ws.Range("C25").Value = None
    ws.Range("C26").Value = "ГНШ #354 ОП Z-44010D"
    ws.Range("C29").Value = "Да"
    ws.Range("C30").Value = 1.0
    ws.Range("C31").Value = 0.25
    ws.Range("C32").Value = 0
    wn.Range("B13").Value = 3  # сварщиков в звене (факт #354: 109 чел-дн / 36 дней = 3,03)

    ex.CalculateFullRebuild()

    def v(addr, sheet=wr):
        return sheet.Range(addr).Value

    d = lambda x: x if isinstance(x, (int, float)) else 0

    print("=" * 70)
    print("KEYS ГНШ #354 — ОП Z-44010D, МЛСП Приразломная")
    print("1700 труб Ду51 x 2 стороны = 3400 обварок | РД | ОЗП | 4 сварщика")
    print("=" * 70)
    print()
    print("ИСХОДНЫЕ")
    print(f"  Обварок:                        {d(v('C16', ws)):>14,.0f}")
    print(f"  Норма на 1 сварщика:            {d(v('C12')):>14,.1f} обв/смену")
    print(f"  Коэфф. условий:                 {d(v('C17')):>14,.2f}")
    print()
    print("ТРУДОЁМКОСТЬ")
    print(f"  Смен-сварщиков:                 {d(v('C32')):>14,.1f}")
    print(f"  Смен на 1 пост (4 сварщика):    {d(v('C22')):>14,.1f}")
    print(f"  Календарных дней:               {d(v('C23')):>14,.0f}")
    print(f"  Чел-часов сварки:               {d(v('C18')):>14,.1f}")
    print(f"  Чел-часов монтажников:          {d(v('C19')):>14,.1f}")
    print(f"  Всего чел-часов звена:          {d(v('C20')):>14,.1f}")
    print(f"  Постов (звеньев):               {d(v('C25')):>14,.0f}")
    print(f"  Людей в звеньях:                {d(v('C27')):>14,.0f}")
    print()
    print("МОНТАЖ / ДЕМОНТАЖ ТРУБ")
    print(f"  Смен на вырезку старых:         {d(v('C46')):>14,.1f}")
    print(f"  Смен на установку новых:        {d(v('C47')):>14,.1f}")
    print(f"  Чел-часов монтаж/демонтаж:      {d(v('C48')):>14,.1f}")
    print(f"  Стоимость:                      {d(v('C49')):>14,.0f} RUB")
    print()
    print("МАСТЕРА И ИТР")
    print(f"  Мастеров:                       {d(v('C51')):>14,.2f} чел")
    print(f"  ИТР/ПТО:                        {d(v('C52')):>14,.2f} чел")
    print(f"  Стоимость мастеров:             {d(v('C54')):>14,.0f} RUB")
    print(f"  Стоимость ИТР:                  {d(v('C55')):>14,.0f} RUB")
    print()
    print("ИТОГО")
    print(f"  Сварка:                         {d(v('C59')):>14,.0f} RUB")
    print(f"  Монтаж/демонтаж труб:           {d(v('C60')):>14,.0f} RUB")
    print(f"  Мастера + ИТР:                  {d(v('C61')):>14,.0f} RUB")
    print(f"  Резерв:                         {d(v('C62')):>14,.0f} RUB")
    print("  " + "-" * 52)
    print(f"  ИТОГО без НДС:                  {d(v('C63')):>14,.0f} RUB")
    print(f"  ИТОГО с НДС 22%:                {d(v('C64')):>14,.0f} RUB")
    print(f"  Чел-часов всего:                {d(v('C65')):>14,.1f}")
    print(f"  Людей всего:                    {d(v('C66')):>14,.1f}")
    print()
    print("СВЕРКА С ФАКТОМ")
    print(f"  Календарь: расчёт {d(v('C23')):.0f} дн | факт 36 дн "
          f"| расхождение {(d(v('C23'))-36)/36*100:+.0f}%")
    print(f"  Сварщиков: расчёт {d(v('C25'))*3:.0f} | факт 4 (109 чел-дн / 36 дн = 3,03 параллельно)")
    print(f"  Доля от контракта (176 217 421 RUB без НДС): "
          f"{d(v('C63'))/CONTRACT_NO_VAT*100:.1f}%")

    wn.Range("B13").Value = 1
    wb.Close(False)
    ex.Quit()


if __name__ == "__main__":
    main()
