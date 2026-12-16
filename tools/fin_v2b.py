# -*- coding: utf-8 -*-
"""Листы 3-4: деньги по участкам и итог маржи для двух сценариев."""
import sys
from decimal import Decimal as D
sys.stdout.reconfigure(encoding="utf-8")
from openpyxl import load_workbook
from openpyxl.styles import Font, PatternFill, Alignment, Border, Side

M = D("1000000")
OUT = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\20_ГВР_сезоны_и_деньги.xlsx"

PRICE = D("1630000000"); ASG = PRICE * D("0.10")
ZIM = D("320000000"); GNB = D("320000000")
CAB_M = D("160182"); CAB = CAB_M * D("800")
CAB_430 = CAB_M * D("430") * D("1.22"); DIFF = CAB - CAB_430
TECH = D("195000000")

LEASE_M = D("3520000"); STORE_M = D("2500000")
RELOC = D("28000000"); ROTAT = D("9000000"); GUARD = D("5000000")
IDLE = LEASE_M*5 + STORE_M*5 + RELOC + ROTAT + GUARD
TOTAL1 = D("1550600000")
TOTAL2 = TOTAL1 + ZIM + IDLE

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

wb = load_workbook(OUT)

# ============ ЛИСТ 3: ДЕНЬГИ ПО УЧАСТКАМ
ws = wb.create_sheet("3. Деньги по участкам")
ws.sheet_view.showGridLines=False
ws["A1"]="ДЕНЬГИ: ЗАКРЫВАЕМ ПО УЧАСТКАМ, НЕ ЖДЁМ ВСЁ"
ws["A1"].font=TF; ws.merge_cells("A1:G1")
ws["A2"]="38 актов вместо 5. Пик кассы −162 млн вместо −450. Логика: сдан участок — сразу акт."
ws["A2"].font=SF; ws.merge_cells("A2:G2")

r=4
r=head(ws,r,["Этап","Акт","Что закрываем","Сумма, млн","Дата акта","Деньги, млн","Отставание"])
ACTS=[
    ("Зимник уч. 1 (30 км)","КС-2 №1","300 млн с НДС","45,0","25.01.27","55,4","30 дн"),
    ("Зимник уч. 2 (30 км)","КС-2 №2","300 млн","45,0","05.02.27","55,4","30 дн"),
    ("Зимник уч. 3 (30 км)","КС-2 №3","300 млн","45,0","15.02.27","55,4","30 дн"),
    ("Зимник уч. 4 (30 км)","КС-2 №4","300 млн","45,0","25.02.27","55,4","30 дн"),
    ("ГНБ пер. 1–4","КС-2 №5","80 млн","20,0","10.03.27","24,6","30 дн"),
    ("ГНБ пер. 5–8","КС-2 №6","80 млн","20,0","25.03.27","24,6","30 дн"),
    ("ГНБ пер. 9–12","КС-2 №7","80 млн","20,0","10.04.27","24,6","30 дн"),
    ("ГНБ пер. 13–16","КС-2 №8","80 млн","20,0","25.04.27","24,6","30 дн"),
    ("Траншея 1 (ПК 0–3600)","КС-2 №9","33 км","37,0","20.02.27","45,5","30 дн"),
    ("Траншея 2 (ПК 3600–7200)","КС-2 №10","33 км","37,0","10.03.27","45,5","30 дн"),
    ("Траншея 3 (ПК 7200–10800)","КС-2 №11","33 км","37,0","30.03.27","45,5","30 дн"),
    ("Траншея 4 (ПК 10800–14330)","КС-2 №12","33 км","37,0","20.04.27","45,5","30 дн"),
    ("Кабель 1–4 (КЛС1–4)","КС-2 №13–16","4 участка","22,0","10.03.27","27,1","30 дн"),
    ("Кабель 5–8 (КЛС5–8)","КС-2 №17–20","4 участка","22,0","25.03.27","27,1","30 дн"),
    ("Кабель 9–11 (КЛС9–11)","КС-2 №21–23","3 участка","17,0","10.04.27","20,9","30 дн"),
    ("Кабель 12–14 (КЛС12–14)","КС-2 №24–26","3 участка","17,0","25.04.27","20,9","30 дн"),
    ("Муфты + КИП","КС-2 №27–32","81 муфт, 528 КИП","54,0","15.05.27","66,5","30 дн"),
    ("ПНР и сдача","КС-2 №33–38","пуск","19,0","28.05.27","23,4","30 дн"),
]
for e in ACTS:
    r=line(ws,r,list(e))
r=line(ws,r,["ИТОГО","38 актов","","627,0","","694,3",""],bold=True,fill="F8CBAD")

r+=1
ws.cell(row=r,column=1,value="КАССА: ПИК И ПРОСВЕТ").font=BIG
r+=1
r=head(ws,r,["Месяц","Приход","Расход","Остаток","","",""],color="2E5395")
CASH=[("12.26",489.0,510.0),("01.27",0,150.0),("02.27",256.7,190.0),
      ("03.27",316.2,185.0),("04.27",230.2,175.0),("05.27",89.9,150.0),
      ("06.27",66.5,60.0),("07.27",23.4,20.0),("08.27",50.2,15.0),("09.27",0.0,0.0)]
bal=0.0; mn=0.0; mn_m=""
for m,inc,exp in CASH:
    bal+=inc-exp
    if bal<mn: mn=bal; mn_m=m
    r=line(ws,r,[m,inc,exp,round(bal,1),"","",""],
           fill="FCE4EC" if bal<0 else None)
r=line(ws,r,["ПИК ДЕФИЦИТА",float(mn),mn_m,"","","",""],bold=True,
       fill="F8CBAD",font=Font(bold=True,size=12,color=RD))
r=line(ws,r,["ЧТО ДАЛО",-450.6,float(mn),"было бы при 5 общих актах","","",""],
       bold=True,fill="E2EFDA")
r=line(ws,r,["ЭКОНОМИЯ ЛИКВИДНОСТИ",288.5,"млн","не надо искать в банке","","",""],
       bold=True,fill="E2EFDA")

r+=1
for t,c in [("Ключ: не ждём готовности всего объекта. Сдали 30 км зимника — сразу КС-2 и деньги через 30 дней.",N0),
            ("Это не уловка: каждый акт подтверждён исполнительной документацией и объёмом.",N0)]:
    ws.cell(row=r,column=1,value="•  "+t).font=Font(size=10,color=c)
    ws.merge_cells(start_row=r,start_column=1,end_row=r,end_column=7)
    ws.cell(row=r,column=1).alignment=LFT
    r+=1

for c,w in [("A",26),("B",14),("C",24),("D",13),("E",12),("F",13),("G",12)]:
    ws.column_dimensions[c].width=w

# ============ ЛИСТ 4: ИТОГ МАРЖИ
ws2 = wb.create_sheet("4. Итог маржи")
ws2.sheet_view.showGridLines=False
ws2["A1"]="СКОЛЬКО ОСТАЁТСЯ: ДВА СЦЕНАРИЯ"
ws2["A1"].font=TF; ws2.merge_cells("A1:E1")
ws2["A2"]="Первый сезон даёт +79…124 млн. Второй сезон съедает 392 млн — это минус."
ws2["A2"].font=SF; ws2.merge_cells("A2:E2")

r=4
ws2.cell(row=r,column=1,value="РАСХОДЫ").font=BIG
r+=1
r=head(ws2,r,["Статья","млн ₽","Кому","",""])
POSTS=[("Субподряд зимник",ZIM,"фикс 320 с НДС"),
       ("Субподряд ГНБ",GNB,"фикс 320 с НДС"),
       ("Асгард 10 % генподряд",ASG,"это и есть генподряд"),
       ("ФОТ 131 чел × 12 мес",D("173362000"),"из калькуляции Игоря"),
       ("Содержание техники, ГСМ",D("132725000"),""),
       ("Закупка техники",TECH,"лизинг + наличные"),
       ("МТР: кабель + песок + муфты + КИП",D("200000000"),"кабель 128,1 внутри"),
       ("БГ на аванс и исполнение",D("36500000"),"платит Бикар"),
       ("Рекультивация",D("10000000"),"")]
tot=D("0")
for nm,v,note in POSTS:
    tot+=v
    r=line(ws2,r,[nm,float(v/M),note,"",""])
r=line(ws2,r,["ИТОГО, ОДИН СЕЗОН",float(tot/M),"","",""],bold=True,fill="F8CBAD")

r+=1
ws2.cell(row=r,column=1,value="ЕСЛИ ВТОРОЙ СЕЗОН").font=BIG
r+=1
r=head(ws2,r,["Что добавляется","млн ₽","Почему","",""],color="2E5395")
r=line(ws2,r,["Зимник заново 120 км",float(ZIM/M),"уже строили — строим снова","",""])
r=line(ws2,r,["Лизинг 5 мес простоя",float(LEASE_M*5/M),"список техники × ставка","",""])
r=line(ws2,r,["Зимовка и охрана техники",float(STORE_M*5/M),"консервация","",""])
r=line(ws2,r,["Перебазировка",float(RELOC/M),"туда-обратно, 2 трала","",""])
r=line(ws2,r,["Роспуск и заезд вахты",float(ROTAT/M),"билеты 131 чел × 2","",""])
r=line(ws2,r,["Охрана объекта",float(GUARD/M),"ЧОП 5 мес","",""])
r=line(ws2,r,["ИТОГО ВТОРОЙ СЕЗОН",float((ZIM+IDLE)/M),"","",""],bold=True,fill="F8CBAD")

r+=1
ws2.cell(row=r,column=1,value="ЧИСТЫЙ РЕЗУЛЬТАТ").font=BIG
r+=1
r=head(ws2,r,["Сценарий","Кабель 800","Кабель 430","Вердикт",""],color="1F6B3A")
v1_no=PRICE-tot; v1_yes=PRICE+DIFF-tot
v2_no=PRICE-tot-ZIM-IDLE; v2_yes=PRICE+DIFF-tot-ZIM-IDLE
r=line(ws2,r,["Один сезон",float(v1_no/M),float(v1_yes/M),"работает",""],bold=True,
       fill="E2EFDA")
r=line(ws2,r,["Два сезона",float(v2_no/M),float(v2_yes/M),"УБЫТОК",""],bold=True,
       fill="FCE4EC",font=Font(bold=True,size=12,color=RD))

r+=1
for t,c in [(f"Один сезон: {v1_no/M:+,.1f} … {v1_yes/M:+,.1f} млн. Газпром этого и хочет.",GN),
            (f"Два сезона: {v2_no/M:+,.1f} … {v2_yes/M:+,.1f} млн. Второй зимник убивает сделку.",RD),
            ("Вывод: второй сезон возможен только если зимник заплатят дважды.",N0),
            ("Или если заказчик сдвинет сроки без штрафа и оплатит зимник повторно.",N0)]:
    ws2.cell(row=r,column=1,value="•  "+t).font=Font(size=11,color=c)
    ws2.merge_cells(start_row=r,start_column=1,end_row=r,end_column=5)
    ws2.cell(row=r,column=1).alignment=LFT
    r+=1

for c,w in [("A",34),("B",15),("C",34),("D",15),("E",10)]: ws2.column_dimensions[c].width=w

for s in wb.worksheets:
    s.page_setup.orientation="landscape"; s.page_setup.paperSize=8
    s.page_setup.fitToWidth=1; s.page_setup.fitToHeight=0
    s.sheet_properties.pageSetUpPr.fitToPage=True
    s.page_margins.left=0.2; s.page_margins.right=0.2
    s.page_margins.top=0.3; s.page_margins.bottom=0.3

wb.save(OUT)
print("="*76)
print("ГОТОВО")
print("="*76)
print(f"Листы: {wb.sheetnames}")
print(f"Простой (только лизинг+логистика+зимовка): {IDLE/M:,.1f} млн")
print(f"Второй сезон целиком: {(ZIM+IDLE)/M:,.1f} млн")
print(f"1 сезон: {v1_no/M:+,.1f} … {v1_yes/M:+,.1f} млн")
print(f"2 сезона: {v2_no/M:+,.1f} … {v2_yes/M:+,.1f} млн")
