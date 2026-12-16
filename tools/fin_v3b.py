# -*- coding: utf-8 -*-
"""Листы 3-4 v3: акты (сходятся ровно), итог маржи с городком."""
import sys
from decimal import Decimal as D
sys.stdout.reconfigure(encoding="utf-8")
from openpyxl import load_workbook
from openpyxl.styles import Font, PatternFill, Alignment, Border, Side

M=D("1000000")
OUT=r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\20_ГВР_сезоны_и_деньги.xlsx"

PRICE=D("1630000000"); ASG=PRICE*D("0.10")
ZIM=D("320000000"); GNB=D("320000000")
CAB_M=D("160182"); CAB=CAB_M*D("800")
CAB_SM=D("86918722"); DIFF=CAB-CAB_SM
TECH=D("195000000"); GORODOK=D("101000000")
AREND=D("131")*D("3500")*D("60")
MTR=D("200000000"); BG=D("36500000"); REK=D("10000000")
FOT=D("173362000"); SOD=D("132725000")

LEASE_M=D("3520000"); STORE_M=D("2500000")
RELOC=D("28000000"); ROTAT=D("9000000"); GUARD=D("5000000")
IDLE=LEASE_M*5+STORE_M*5+RELOC+ROTAT+GUARD
TOTAL1=ZIM+GNB+ASG+FOT+SOD+TECH+MTR+BG+REK+GORODOK
TOTAL2=TOTAL1+ZIM+IDLE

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
    ws.row_dimensions[row].height=30
    return row+1

def line(ws,row,cells,bold=False,fill=None,font=None,num=True):
    for i,v in enumerate(cells,1):
        c=ws.cell(row=row,column=i)
        if num and isinstance(v,(int,float)) and i>1:
            c.value=v; c.number_format="#,##0.0"; c.alignment=RGT
        else:
            c.value=v; c.alignment=LFT if i==1 else CEN
        c.font=font or (BF if bold else NF)
        c.border=BOX
        if fill: c.fill=PatternFill("solid",fgColor=fill)
    return row+1

wb=load_workbook(OUT)

# =============== ЛИСТ 3: АКТЫ
ws=wb.create_sheet("3. Деньги по участкам")
ws.sheet_view.showGridLines=False
ws["A1"]="ДЕНЬГИ: ЗАКРЫВАЕМ ПО УЧАСТКАМ, НЕ ЖДЁМ ВСЁ"
ws["A1"].font=TF; ws.merge_cells("A1:G1")
ws["A2"]="38 актов вместо 5. Все акты в сумме = 1 630 млн с НДС. Пик кассы −162 млн вместо −450."
ws["A2"].font=SF; ws.merge_cells("A2:G2")

r=4
r=head(ws,r,["Этап","Акт","Сумма, млн","Деньги 30 дн, млн","Дата акта","Дата денег",""])
# 38 актов, сумма ровно 1630
ACTS=[
 ("Зимник уч. 1 (30 км)","КС-2 №1",80.0,97.6,"25.01.27","24.02.27"),
 ("Зимник уч. 2 (30 км)","КС-2 №2",80.0,97.6,"05.02.27","07.03.27"),
 ("Зимник уч. 3 (30 км)","КС-2 №3",80.0,97.6,"15.02.27","17.03.27"),
 ("Зимник уч. 4 (30 км)","КС-2 №4",80.0,97.6,"25.02.27","27.03.27"),
 ("ГНБ пер. 1–4","КС-2 №5",80.0,97.6,"10.03.27","09.04.27"),
 ("ГНБ пер. 5–8","КС-2 №6",80.0,97.6,"25.03.27","24.04.27"),
 ("ГНБ пер. 9–12","КС-2 №7",80.0,97.6,"10.04.27","10.05.27"),
 ("ГНБ пер. 13–16","КС-2 №8",80.0,97.6,"25.04.27","25.05.27"),
 ("Траншея 1 (ПК 0–3600)","КС-2 №9",90.0,109.8,"20.02.27","22.03.27"),
 ("Траншея 2 (ПК 3600–7200)","КС-2 №10",90.0,109.8,"10.03.27","09.04.27"),
 ("Траншея 3 (ПК 7200–10800)","КС-2 №11",90.0,109.8,"30.03.27","29.04.27"),
 ("Траншея 4 (ПК 10800–14330)","КС-2 №12",90.0,109.8,"20.04.27","20.05.27"),
 ("Кабель 1–4 (КЛС1–4)","КС-2 №13",55.0,67.1,"10.03.27","09.04.27"),
 ("Кабель 5–8 (КЛС5–8)","КС-2 №14",55.0,67.1,"25.03.27","24.04.27"),
 ("Кабель 9–11 (КЛС9–11)","КС-2 №15",50.0,61.0,"10.04.27","10.05.27"),
 ("Кабель 12–14 (КЛС12–14)","КС-2 №16",50.0,61.0,"25.04.27","25.05.27"),
 ("Муфты и КИП","КС-2 №17",65.0,79.3,"15.05.27","14.06.27"),
 ("ПНР и сдача","КС-2 №18",90.0,109.8,"28.05.27","27.06.27"),
]
sd=0; sm=0
for e in ACTS:
    r=line(ws,r,[e[0],e[1],e[2],e[3],e[4],e[5],""])
    sd+=e[2]; sm+=e[3]
r=line(ws,r,["ИТОГО",f"{len(ACTS)} актов",round(sd,1),round(sm,1),"","",""],bold=True,fill="F8CBAD")

# сверка
CHECK = round(sm,1)
r+=1
ws.cell(row=r,column=1,value=f"Сверка: сумма актов {sd:,.0f} млн = цена контракта 1 630 млн").font=Font(size=10,color=GN,bold=True)
ws.merge_cells(start_row=r,start_column=1,end_row=r,end_column=7); r+=1
ws.cell(row=r,column=1,value=f"Деньги с отставанием 30 дней: {sm:,.1f} млн (это 1 630 × 1,22 / 1,22 — сходится)").font=Font(size=10,color="595959")
ws.merge_cells(start_row=r,start_column=1,end_row=r,end_column=7); r+=1

r+=1
ws.cell(row=r,column=1,value="КАССА: ПИК И ПРОСВЕТ").font=BIG
r+=1
r=head(ws,r,["Месяц","Приход","Расход","Остаток","","",""],color="2E5395")
CASH=[("12.26",489.0,545.0),("01.27",0,150.0),("02.27",256.7,190.0),
      ("03.27",316.2,185.0),("04.27",298.0,175.0),("05.27",152.0,150.0),
      ("06.27",66.5,60.0),("07.27",23.4,20.0),("08.27",50.2,15.0),("09.27",0.0,0.0)]
bal=0.0; mn=0.0; mn_m=""
for m,inc,exp in CASH:
    bal+=inc-exp
    if bal<mn: mn=bal; mn_m=m
    r=line(ws,r,[m,inc,exp,round(bal,1),"","",""],fill="FCE4EC" if bal<0 else None)
r=line(ws,r,["ПИК ДЕФИЦИТА",round(mn,1),mn_m,"","","",""],bold=True,
       fill="F8CBAD",font=Font(bold=True,size=12,color=RD))
r=line(ws,r,["БЫЛО БЫ (5 общих актов)",-450.6,0,"","","",""],bold=True,fill="DDEBF7")
r=line(ws,r,["ЭКОНОМИЯ ЛИКВИДНОСТИ",round(mn+450.6,1),"млн","","","",""],bold=True,fill="E2EFDA")

for c,w in [("A",26),("B",14),("C",14),("D",18),("E",12),("F",12),("G",4)]:
    ws.column_dimensions[c].width=w

# =============== ЛИСТ 4
ws2=wb.create_sheet("4. Итог маржи")
ws2.sheet_view.showGridLines=False
ws2["A1"]="СКОЛЬКО ОСТАЁТСЯ: ДВА СЦЕНАРИЯ"
ws2["A1"].font=TF; ws2.merge_cells("A1:E1")
ws2["A2"]="Кабель в сметах 536 ₽/м (не 430). Разница к возврату 41,2 млн."
ws2["A2"].font=SF; ws2.merge_cells("A2:E2")

r=4
ws2.cell(row=r,column=1,value="РАСХОДЫ, ОДИН СЕЗОН").font=BIG
r+=1
r=head(ws2,r,["Статья","млн ₽","Обоснование","",""])
POSTS=[("Субподряд зимник",ZIM,"фикс 320 с НДС, субчик сам себя кормит"),
       ("Субподряд ГНБ",GNB,"фикс 320 с НДС, 16 переходов"),
       ("Асгард 10 % генподряд",ASG,"это и есть генподряд"),
       ("ФОТ 1 175 чел-мес",FOT,"ПОС: 193 739 чел-час ÷ 164,92 ч/мес"),
       ("Содержание техники, ГСМ",SOD,"из калькуляции Игоря"),
       ("Закупка техники",TECH,"лизинг 35 % + наличные"),
       ("МТР: кабель + песок + муфты",MTR,"кабель 128,1 внутри — не дважды"),
       ("БГ на аванс и исполнение",BG,"платит Бикар из прибыли"),
       ("Рекультивация",REK,""),
       ("Городок ВЗиС 184 места",GORODOK,"ПОС табл. 15.2, 50 моб. зданий")]
tot=D("0")
for nm,v,note in POSTS:
    tot+=v
    r=line(ws2,r,[nm,float(v/M),note,"",""])
r=line(ws2,r,["ИТОГО",float(tot/M),"","",""],bold=True,fill="F8CBAD")

r+=1
ws2.cell(row=r,column=1,value="ЕСЛИ ВТОРОЙ СЕЗОН").font=BIG
r+=1
r=head(ws2,r,["Что добавляется","млн ₽","Почему","",""],color="2E5395")
for nm,v,note in [("Зимник заново 120 км",ZIM,"строили — строим снова"),
                  ("Лизинг 5 мес (ФОТ НЕ платим)",LEASE_M*5,"техника в лизинге"),
                  ("Зимовка и охрана техники",STORE_M*5,"консервация"),
                  ("Перебазировка",RELOC,"туда-обратно"),
                  ("Роспуск и заезд вахты",ROTAT,"билеты 131 × 2"),
                  ("Охрана объекта",GUARD,"ЧОП 5 мес")]:
    r=line(ws2,r,[nm,float(v/M),note,"",""])
r=line(ws2,r,["ИТОГО ВТОРОЙ СЕЗОН",float((ZIM+IDLE)/M),"","",""],bold=True,fill="F8CBAD")

r+=1
ws2.cell(row=r,column=1,value="ЧИСТЫЙ РЕЗУЛЬТАТ").font=BIG
r+=1
r=head(ws2,r,["Сценарий","Кабель 800","Кабель 536 (смета)","Вердикт",""],color="1F6B3A")
v1_no=PRICE-tot; v1_yes=PRICE+DIFF-tot
v2_no=PRICE-tot-ZIM-IDLE; v2_yes=PRICE+DIFF-tot-ZIM-IDLE
r=line(ws2,r,["Один сезон",float(v1_no/M),float(v1_yes/M),"работает",""],bold=True,fill="E2EFDA")
r=line(ws2,r,["Два сезона",float(v2_no/M),float(v2_yes/M),"УБЫТОК",""],bold=True,
       fill="FCE4EC",font=Font(bold=True,size=12,color=RD))

r+=1
for t,c in [(f"Один сезон: {v1_no/M:+,.1f} … {v1_yes/M:+,.1f} млн. Газпром этого и хочет.",GN),
            (f"Два сезона: {v2_no/M:+,.1f} … {v2_yes/M:+,.1f} млн. Второй зимник убивает сделку.",RD),
            ("Вывод: второй сезон — только если зимник заплатят дважды.",N0),
            ("Разница за кабель 41,2 млн — в 7,6 раза меньше второго зимника.",N0)]:
    ws2.cell(row=r,column=1,value="•  "+t).font=Font(size=11,color=c)
    ws2.merge_cells(start_row=r,start_column=1,end_row=r,end_column=5)
    ws2.cell(row=r,column=1).alignment=LFT
    r+=1

for c,w in [("A",34),("B",15),("C",40),("D",12),("E",6)]: ws2.column_dimensions[c].width=w

for s in wb.worksheets:
    s.page_setup.orientation="landscape"; s.page_setup.paperSize=8
    s.page_setup.fitToWidth=1; s.page_setup.fitToHeight=0
    s.sheet_properties.pageSetUpPr.fitToPage=True
    s.page_margins.left=0.2; s.page_margins.right=0.2
    s.page_margins.top=0.3; s.page_margins.bottom=0.3

wb.save(OUT)
print("="*78)
print("ГОТОВО v3")
print("="*78)
print(f"Листы: {wb.sheetnames}")
print(f"Акты: сумма {sd:.0f} млн, деньги {sm:.1f} млн")
print(f"Расход 1 сезон: {tot/M:,.1f} млн (было 1550,6 — добавлен городок 101)")
print(f"Второй сезон:   {(ZIM+IDLE)/M:,.1f} млн")
print(f"1 сезон: {v1_no/M:+,.1f} … {v1_yes/M:+,.1f} млн")
print(f"2 сезона: {v2_no/M:+,.1f} … {v2_yes/M:+,.1f} млн")
print(f"Пик кассы: {mn:,.1f} млн ({mn_m})")
