# -*- coding: utf-8 -*-
"""Листы 3-4-5: сравнение сезонов, кабель в 3 захода, итог маржи."""
import sys
from decimal import Decimal as D
sys.stdout.reconfigure(encoding="utf-8")
from openpyxl import load_workbook
from openpyxl.styles import Font, PatternFill, Alignment, Border, Side
from openpyxl.utils import get_column_letter

M = D("1000000")
OUT = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\20_ГВР_сезоны_и_деньги.xlsx"

PRICE = D("1630000000"); ASG = PRICE * D("0.10")
ZIM = D("320000000"); GNB = D("320000000")
CAB_M = D("160182"); CAB = CAB_M * D("800")
CAB_430 = CAB_M * D("430") * D("1.22")
DIFF = CAB - CAB_430
TECH = D("195000000")

N0="1F3864"; RD="C00000"; GN="1F6B3A"
TF=Font(bold=True,size=16,color=N0); SF=Font(size=10,italic=True,color="595959")
HF=Font(bold=True,color="FFFFFF",size=11); BF=Font(bold=True,size=11)
NF=Font(size=10); BIG=Font(bold=True,size=13)
thin=Side(style="thin",color="A6A6A6")
BOX=Border(left=thin,right=thin,top=thin,bottom=thin)
CEN=Alignment(horizontal="center",vertical="center",wrap_text=True)
LFT=Alignment(horizontal="left",vertical="center",wrap_text=True)
RGT=Alignment(horizontal="right",vertical="center")

def head(ws,row,cells,color=N0):
    for i,h in enumerate(cells,1):
        c=ws.cell(row=row,column=i,value=h)
        c.font=HF; c.fill=PatternFill("solid",fgColor=color)
        c.alignment=CEN; c.border=BOX
    ws.row_dimensions[row].height=28
    return row+1

def line(ws,row,cells,bold=False,fill=None,font=None):
    for i,v in enumerate(cells,1):
        c=ws.cell(row=row,column=i)
        if isinstance(v,(int,float)):
            c.value=v; c.number_format="#,##0.0"; c.alignment=RGT
        else:
            c.value=v; c.alignment=LFT if i==1 else CEN
        c.font=font or (BF if bold else NF)
        c.border=BOX
        if fill: c.fill=PatternFill("solid",fgColor=fill)
    return row+1

wb = load_workbook(OUT)

# ================== ЛИСТ 3: СРАВНЕНИЕ СЕЗОНОВ
ws = wb.create_sheet("3. Сравнение сезонов")
ws.sheet_view.showGridLines=False
ws["A1"]="ОДИН СЕЗОН ИЛИ ДВА: ЧТО ГОВОРИТ ПРОЕКТ"
ws["A1"].font=TF
ws.merge_cells("A1:E1")
ws["A2"]="ПОС Том 5.1, стр. 126, таблица 16.1 — нормативная продолжительность этапа 8.1.1"
ws["A2"].font=SF
ws.merge_cells("A2:E2")

r=4
r=head(ws,r,["Документ / показатель","Значение","Что это значит","",""])
r=line(ws,r,["ПОС: нормативная продолжительность","21 месяц","с коэффициентом 1,6 для ЯНАО","",""])
r=line(ws,r,["ПОС: с интенсификацией (вахта)","15 месяцев","вот на это рассчитывает проект","",""],bold=True)
r=line(ws,r,["Участок ПБ ГП1 – КУ №2 (80 км)","8 месяцев","","",""])
r=line(ws,r,["Участок КУ №2 – ПБ КС1 (65 км)","7 месяцев","","",""])
r=line(ws,r,["","","","",""])
r=line(ws,r,["Наш сезон: декабрь – май","6 месяцев","в 2,5 раза быстрее норматива","",""],bold=True,fill="FCE4EC")
r=line(ws,r,["Дней с температурой ≤ 0 °C","248 дней","ТЗ, метеостанция Марресаля","",""])
r=line(ws,r,["Тёплый период","117 дней","примерно 1 июня – 26 сентября","",""])
r=line(ws,r,["","","","",""])
r=line(ws,r,["Зимник: можно строить","с 01.11","устойчивый минус","",""])
r=line(ws,r,["Зимник: работает","декабрь – апрель","","",""])
r=line(ws,r,["ЗИМНИК ТАЕТ","31.05.2027","вскрытие рек, лёд уходит","",""],bold=True,fill="FCE4EC")
r=line(ws,r,["Новый зимник","01.11.2027","раньше нельзя","",""],bold=True)
r=line(ws,r,["Простой между сезонами","5 месяцев","июнь – октябрь 2027","",""])

r+=1
ws.cell(row=r,column=1,value="СРАВНЕНИЕ ВАРИАНТОВ").font=BIG
r+=1
r=head(ws,r,["Показатель","Один сезон","Два сезона","",""],color="2E5395")
r=line(ws,r,["Финиш","28.05.2027","31.05.2028","",""],bold=True)
r=line(ws,r,["Запас до таяния","3 дня","27 дней","",""],font=Font(size=10,color=RD))
r=line(ws,r,["Темп","2,5× от норматива","нормальный","",""])
r=line(ws,r,["Бригад на траншее","3 (2 в 2 смены)","2","",""])
r=line(ws,r,["Зимник строим","1 раз","2 раза (320 в цене)","",""])
r=line(ws,r,["Простой","0","5 месяцев","",""])
r=line(ws,r,["Стоимость простоя","0","50–60 млн","",""])
r=line(ws,r,["Риск срыва","высокий","средний","",""],bold=True)
r=line(ws,r,["Деньги","приходят раньше","растянуты на 2 года","",""])

r+=1
ws.cell(row=r,column=1,value="ЧТО РЕШАТЬ").font=BIG
r+=1
for t in ["Если идём в один сезон — нужен запас по кабелю. Заказ минимум 3 партии, первая оплата 21.12.",
          "Если кабель опоздает хоть на 2 недели — укладка сдвигается, зимник тает.",
          "Второй сезон безопаснее, но 5 месяцев простоя и деньги позже.",
          "Компромисс: планировать два сезона, но стараться закрыть максимум в первый."]:
    ws.cell(row=r,column=1,value="•  "+t).font=Font(size=10)
    ws.merge_cells(start_row=r,start_column=1,end_row=r,end_column=5)
    ws.cell(row=r,column=1).alignment=LFT
    r+=1

for c,w in [("A",44),("B",20),("C",26),("D",16),("E",16)]: ws.column_dimensions[c].width=w

# ================== ЛИСТ 4: КАБЕЛЬ В 3 ЗАХОДА
ws2 = wb.create_sheet("4. Кабель в 3 захода")
ws2.sheet_view.showGridLines=False
ws2["A1"]="КАБЕЛЬ: 3 ПАРТИИ, ПРЕДОПЛАТА 50 %, ОСТАТОК ПОСЛЕ ПОСТАВКИ"
ws2["A1"].font=TF
ws2.merge_cells("A1:F1")
ws2["A2"]=f"Всего 160 182 м × 800 ₽ = {CAB/M:,.1f} млн с НДС. Поставка 7 недель от оплаты."
ws2["A2"].font=SF
ws2.merge_cells("A2:F2")

r=4
r=head(ws2,r,["Партия","Участки","Метров","Сумма, млн","50 % аванс","50 % после"])
PARTS=[("1","КЛС1–КЛС5",D("57836"),"21.12.26","08.02.27"),
       ("2","КЛС6–КЛС10",D("53606"),"20.01.27","10.03.27"),
       ("3","КЛС11–КЛС14",D("48740"),"20.02.27","10.04.27")]
tot_amt=D("0")
for n,kls,ln,adv,deliv in PARTS:
    amt=ln*D("800"); tot_amt+=amt
    r=line(ws2,r,[f"Партия {n}",kls,f"{ln:,.0f} м",float(amt/M),
                  f"{amt*D('0.5')/M:,.1f} · {adv}",f"{amt*D('0.5')/M:,.1f} · {deliv}"])
r=line(ws2,r,["ИТОГО","14 участков","160 182 м",float(tot_amt/M),float(tot_amt*D("0.5")/M),
              float(tot_amt*D("0.5")/M)],bold=True,fill="F8CBAD")

r+=1
ws2.cell(row=r,column=1,value="ЧТО ЭТО ДАЁТ").font=BIG
r+=1
for t in [f"Если брать сразу: {CAB*D('0.5')/M:,.1f} млн аванса в декабре.",
          f"В 3 захода: {CAB*D('0.5')/D('3')/M:,.1f} млн в декабре, остальное в январе и феврале.",
          f"Освобождается {CAB*D('0.5')*D('2')/D('3')/M:,.1f} млн в самый тяжёлый месяц.",
          "Риск: партия 3 приходит 10.04. Успеть уложить до таяния — 3 недели.",
          "Если кабель опоздает — укладка встанет, зимник тает 31.05."]:
    ws2.cell(row=r,column=1,value="•  "+t).font=Font(size=10)
    ws2.merge_cells(start_row=r,start_column=1,end_row=r,end_column=6)
    ws2.cell(row=r,column=1).alignment=LFT
    r+=1

for c,w in [("A",12),("B",22),("C",14),("D",14),("E",22),("F",22)]: ws2.column_dimensions[c].width=w

# ================== ЛИСТ 5: ИТОГ
ws3 = wb.create_sheet("5. Итог маржи")
ws3.sheet_view.showGridLines=False
ws3["A1"]="СКОЛЬКО ЗАРАБОТАЕМ"
ws3["A1"].font=TF
ws3.merge_cells("A1:D1")
ws3["A2"]="Маржа не зависит от количества сезонов. Зависит от возврата разницы за кабель."
ws3["A2"].font=SF
ws3.merge_cells("A2:D2")

r=4
r=head(ws3,r,["Статья","млн ₽","Кому","Комментарий"])
POSTS=[("Цена контракта с НДС",PRICE,"заказчик",""),
       ("Субподряд зимник",ZIM,"фикс 320 с НДС",""),
       ("Субподряд ГНБ",GNB,"фикс 320 с НДС","16 переходов, 2 трубы"),
       ("Асгард 10 %",ASG,"генподряд","это и есть генподряд"),
       ("ФОТ 131 чел × 12 мес",D("173362000"),"",""),
       ("Содержание техники, ГСМ",D("132725000"),"",""),
       ("Закупка техники",TECH,"лизинг + наличные",""),
       ("МТР: кабель + песок + муфты + КИП",D("200000000"),"","кабель внутри"),
       ("БГ на аванс и исполнение",D("36500000"),"платит Бикар",""),
       ("Рекультивация",D("10000000"),"","")]
tot=D("0")
r=line(ws3,r,[POSTS[0][0],float(POSTS[0][1]/M),POSTS[0][2],POSTS[0][3]],bold=True,fill="E2EFDA")
for nm,v,who,note in POSTS[1:]:
    tot+=v
    r=line(ws3,r,[nm,float(v/M),who,note])
r=line(ws3,r,["ИТОГО РАСХОД",float(tot/M),"",""],bold=True,fill="F8CBAD")

r+=1
sal_no=PRICE-tot
sal_yes=PRICE+DIFF-tot
r=line(ws3,r,["МАРЖА без возврата за кабель",float(sal_no/M),"",""],bold=True,
       fill="FFF2CC",font=Font(bold=True,size=13,color=RD if sal_no<0 else GN))
r=line(ws3,r,["МАРЖА с возвратом за кабель",float(sal_yes/M),"",""],bold=True,
       fill="E2EFDA",font=Font(bold=True,size=13,color=GN))
r=line(ws3,r,["Разница за кабель",float(DIFF/M),"","800 vs 430 ₽/м, 160 182 м"],bold=True)
r=line(ws3,r,["Без техники (она актив)",float((PRICE-(tot-TECH))/M),
              float((PRICE+DIFF-(tot-TECH))/M),"деньги в кассе"],bold=True)
r=line(ws3,r,["С техникой (износ 20 %)",float((PRICE-(tot-TECH)+TECH*D('0.8'))/M),
              float((PRICE+DIFF-(tot-TECH)+TECH*D('0.8'))/M),"актив"],bold=True,fill="DDEEF7")

r+=1
ws3.cell(row=r,column=1,value="ВЫВОД").font=BIG
r+=1
for t,c in [(f"Без возврата за кабель: маржа {sal_no/M:+,.1f} млн. Тонко.",RD),
            (f"С возвратом: маржа {sal_yes/M:+,.1f} млн. Нормально.",GN),
            (f"Разница {DIFF/M:,.1f} млн — это предмет разговора с заказчиком.",N0),
            ("Кабель 800 ₽/м против 430 ₽/м в смете Газпрома.",N0)]:
    ws3.cell(row=r,column=1,value="•  "+t).font=Font(size=11,color=c)
    ws3.merge_cells(start_row=r,start_column=1,end_row=r,end_column=4)
    ws3.cell(row=r,column=1).alignment=LFT
    r+=1

for c,w in [("A",44),("B",16),("C",24),("D",40)]: ws3.column_dimensions[c].width=w

for s in wb.worksheets:
    s.page_setup.orientation="landscape"
    s.page_setup.paperSize=8
    s.page_setup.fitToWidth=1
    s.page_setup.fitToHeight=0
    s.sheet_properties.pageSetUpPr.fitToPage=True
    s.page_margins.left=0.2; s.page_margins.right=0.2
    s.page_margins.top=0.3; s.page_margins.bottom=0.3

wb.save(OUT)
print("=" * 80)
print("ГОТОВО")
print("=" * 80)
print(f"Листы: {wb.sheetnames}")
print(f"\nРасход: {tot/M:,.1f}")
print(f"Маржа без возврата: {sal_no/M:+,.1f}")
print(f"Маржа с возвратом:  {sal_yes/M:+,.1f}")
print(f"Разница за кабель:  {DIFF/M:,.1f}")
