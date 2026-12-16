# -*- coding: utf-8 -*-
"""
ФИНАЛ: два сезонных варианта. Кабель в 3 захода 50/50.
Крупно для экрана 65".
"""
import sys
from datetime import date, timedelta
from decimal import Decimal as D
sys.stdout.reconfigure(encoding="utf-8")
from openpyxl import Workbook
from openpyxl.styles import Font, PatternFill, Alignment, Border, Side
from openpyxl.utils import get_column_letter

M = D("1000000")
OUT = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\20_ГВР_сезоны_и_деньги.xlsx"

CONTRACT = date(2026, 12, 11)
D_AV = CONTRACT + timedelta(days=7)
D_ST = D_AV + timedelta(days=5)
PRICE = D("1630000000"); ASG = PRICE * D("0.10")
ZIM = D("320000000"); GNB = D("320000000")
CAB = D("160182") * D("800")

N0="1F3864"; RD="C00000"; GN="1F6B3A"
F_Z="FFE699"; F_G="BDD7EE"; F_B="E2EFDA"; F_A="D9D2E9"
F_M="FFF2CC"; F_R="FCE4EC"; F_S="DDEBF7"
TF=Font(bold=True,size=17,color=N0); SF=Font(size=10,italic=True,color="595959")
HF=Font(bold=True,color="FFFFFF",size=11); BF=Font(bold=True,size=11)
NF=Font(size=10); BIG=Font(bold=True,size=13)
thin=Side(style="thin",color="A6A6A6")
BOX=Border(left=thin,right=thin,top=thin,bottom=thin)
CEN=Alignment(horizontal="center",vertical="center",wrap_text=True)
LFT=Alignment(horizontal="left",vertical="center",wrap_text=True)
RGT=Alignment(horizontal="right",vertical="center")

wb = Workbook()

def gant(ws, title, sub, works, color_hdr=N0, axis=(date(2026,11,1), date(2028,7,31))):
    ws.sheet_view.showGridLines = False
    ws["A1"]=title; ws["A1"].font=TF
    ws.merge_cells("A1:H1")
    ws["A2"]=sub; ws["A2"].font=SF
    ws.merge_cells("A2:H2")
    HDR=4
    for i,h in enumerate(["№","Работа","Исполнитель","Ресурсы","Начало","Конец","Дней","млн ₽"],1):
        c=ws.cell(row=HDR,column=i,value=h)
        c.font=HF; c.fill=PatternFill("solid",fgColor=color_hdr)
        c.alignment=CEN; c.border=BOX
    ws.row_dimensions[HDR].height=32
    AX=9
    a0,a1=axis
    nd=(a1-a0).days+1
    # месяцы
    mr=HDR+1; cur=None; si=0
    for i in range(nd):
        d=a0+timedelta(days=i)
        if cur is None: cur=(d.year,d.month); si=i
        elif (d.year,d.month)!=cur:
            c=ws.cell(row=mr,column=AX+si)
            c.value=f"{cur[1]:02d}.{str(cur[0])[2:]}"
            c.font=Font(bold=True,size=10,color="FFFFFF")
            c.fill=PatternFill("solid",fgColor="2E5395"); c.alignment=CEN
            ws.merge_cells(start_row=mr,start_column=AX+si,end_row=mr,end_column=AX+i-1)
            cur=(d.year,d.month); si=i
    c=ws.cell(row=mr,column=AX+si)
    c.value=f"{cur[1]:02d}.{str(cur[0])[2:]}"
    c.font=Font(bold=True,size=10,color="FFFFFF")
    c.fill=PatternFill("solid",fgColor="2E5395"); c.alignment=CEN
    ws.merge_cells(start_row=mr,start_column=AX+si,end_row=mr,end_column=AX+nd-1)
    ws.row_dimensions[mr].height=20
    # дни
    dr=mr+1
    for i in range(nd):
        d=a0+timedelta(days=i)
        c=ws.cell(row=dr,column=AX+i,value=d.day)
        c.font=Font(size=7,color="595959"); c.alignment=CEN
        if d.weekday()>=5: c.fill=PatternFill("solid",fgColor="E7E6E6")
        ws.column_dimensions[get_column_letter(AX+i)].width=2.8
    ws.row_dimensions[dr].height=14
    r=dr+1
    for num,name,who,res,da,db,amt,col in works:
        ws.cell(row=r,column=1,value=num).font=NF
        ws.cell(row=r,column=1).alignment=CEN
        ws.cell(row=r,column=2,value=name).font=Font(size=10)
        ws.cell(row=r,column=2).alignment=LFT
        cw=ws.cell(row=r,column=3,value=who); cw.font=Font(size=9); cw.alignment=CEN
        cw.fill=PatternFill("solid",fgColor=col)
        ws.cell(row=r,column=4,value=res).font=Font(size=9)
        ws.cell(row=r,column=4).alignment=LFT
        ws.cell(row=r,column=5,value=da.strftime("%d.%m.%y")).font=NF
        ws.cell(row=r,column=5).alignment=CEN
        ws.cell(row=r,column=6,value=db.strftime("%d.%m.%y")).font=NF
        ws.cell(row=r,column=6).alignment=CEN
        ws.cell(row=r,column=7,value=(db-da).days+1).font=NF
        ws.cell(row=r,column=7).alignment=CEN
        ca=ws.cell(row=r,column=8,value=float(amt/M))
        ca.number_format="#,##0.0"; ca.font=Font(size=10,bold=True); ca.alignment=RGT
        for i in range(max(0,(da-a0).days), min(nd,(db-a0).days+1)):
            ws.cell(row=r,column=AX+i).fill=PatternFill("solid",fgColor=col)
        for ci in range(1,9): ws.cell(row=r,column=ci).border=BOX
        r+=1
    for c,w in [("A",4),("B",38),("C",16),("D",24),("E",8),("F",8),("G",6),("H",10)]:
        ws.column_dimensions[c].width=w
    ws.freeze_panes="I6"
    return r

# ============================ ЛИСТ 1: ОДИН СЕЗОН
ws1 = wb.active; ws1.title="1. Один сезон"
W1 = [
    ("1","Контракт, БГ на аванс","Асгард","2 недели",CONTRACT,CONTRACT+timedelta(days=7),D("36000000"),F_A),
    ("2","Аванс 30 % на ОБС","Заказчик","489 млн",D_AV,D_AV,D("0"),F_A),
    ("3","Аванс 50 % кабель партия 1 (5 участков)","Бикар","23,1 млн",
     D_AV+timedelta(days=3),D_AV+timedelta(days=3),CAB*D("0.5")*D("0.36"),F_S),
    ("4","Аванс 50 % кабель партия 2 (5 участков)","Бикар","21,4 млн",
     date(2027,1,20),date(2027,1,20),CAB*D("0.5")*D("0.33"),F_S),
    ("5","Аванс 50 % кабель партия 3 (4 участка)","Бикар","19,5 млн",
     date(2027,2,20),date(2027,2,20),CAB*D("0.5")*D("0.31"),F_S),
    ("6","Авансы субчикам 30 %","Бикар","96 + 96 млн",
     D_AV+timedelta(days=2),D_AV+timedelta(days=4),ZIM*D("0.3")+GNB*D("0.3"),F_B),
    ("7","Лизинг 35 % + мелкая техника","Бикар","68 + 58 млн",
     D_AV+timedelta(days=3),D_AV+timedelta(days=20),D("126000000"),F_B),
    ("8","Мобилизация, тралы, люди","Бикар","2 трала, 4 автобуса",
     D_AV+timedelta(days=4),D_ST,D("40000000"),F_B),
    ("9","ПЕСОК: тралы на начало зимника","Бикар","5 732 мешка",
     D_AV+timedelta(days=5),D_ST+timedelta(days=25),D("9200000"),F_M),
    ("10","Зимник: бригада 1 (ПК 0–600)","Субподряд зимник","2 смены",
     D_ST,D_ST+timedelta(days=20),ZIM*D("0.25")/D("1.22"),F_Z),
    ("11","Зимник: бригада 2 (ПК 600–1200)","Субподряд зимник","2 смены",
     D_ST,D_ST+timedelta(days=20),ZIM*D("0.25")/D("1.22"),F_Z),
    ("12","Переправы 10 шт — рубим лёд, качаем воду","Субподряд зимник","Трэколы 4",
     D_ST+timedelta(days=5),D_ST+timedelta(days=30),D("11000000"),F_Z),
    ("13","АКТ 1: зимник сдан (4 участка)","Бикар → Асгард","КС-2",
     date(2027,1,20),date(2027,1,25),D("0"),"C6E0B4"),
    ("14","Деньги по акту 1","Заказчик","290 млн",date(2027,2,20),date(2027,2,25),D("0"),"C6E0B4"),
    ("15","Траншея: бригада 1 (ПК 0–7165) 2 смены","Бикар","фреза 1,4 м, 40 чел",
     D_ST,D_ST+timedelta(days=49),D("105000000"),F_B),
    ("16","Траншея: бригада 2 (ПК 7165–14330) 2 смены","Бикар","фреза 1,4 м, 40 чел",
     D_ST+timedelta(days=25),D_ST+timedelta(days=75),D("105000000"),F_B),
    ("17","Песок по трассе: 2 КМУ, 2 смены","Бикар","4 мешка/100 м, 30 дней",
     D_ST+timedelta(days=10),D_ST+timedelta(days=42),D("18000000"),F_M),
    ("18","Кабель партия 1: поставка","Бикар","08.02",date(2027,2,8),date(2027,2,11),
     CAB*D("0.5")*D("0.36"),F_S),
    ("19","Кабель партия 2: поставка","Бикар","10.03",date(2027,3,10),date(2027,3,13),
     CAB*D("0.5")*D("0.33"),F_S),
    ("20","Кабель партия 3: поставка","Бикар","10.04",date(2027,4,10),date(2027,4,13),
     CAB*D("0.5")*D("0.31"),F_S),
    ("21","Укладка кабеля 143,3 км","Бикар","2 колонны",
     date(2027,2,8),date(2027,4,30),D("22000000"),F_B),
    ("22","ГНБ: 16 переходов, 2 трубы Ду110, 32 приямка","Субподряд ГНБ",
     "установки 100Т и 50Т",D_ST,D_ST+timedelta(days=108),GNB/D("1.22"),F_G),
    ("23","Муфты 81 шт, сварка","Бикар","4 сварщика",
     date(2027,3,20),date(2027,5,20),D("36000000"),F_B),
    ("24","КИП 528 шт, заземление","Бикар","бригада 8",
     date(2027,3,20),date(2027,5,20),D("30000000"),F_B),
    ("25","ПНР, сдача","Бикар","лаборатория",
     date(2027,5,1),date(2027,5,28),D("23000000"),F_B),
    ("26","КРАЙНЯЯ ДАТА: зимник тает 31.05","—","риск","—" if False else date(2027,5,31),
     date(2027,5,31),D("0"),F_R),
]
s1 = (f"Старт {D_ST:%d.%m} · зимник 2 бригады — сдан 20.01 · кабель в 3 захода · "
      f"финиш 28.05.27 — за 3 дня до таяния")
rr = gant(ws1,"ВАРИАНТ 1: ВСЁ ЗА ОДИН СЕЗОН — ФИНИШ 28.05.2027",s1,W1)
rr += 1
ws1.cell(row=rr,column=2,value="РИСК").font=BIG
rr += 1
for t in ["Запас до таяния — 3 дня. Любая задержка = зимник растаял.",
          "Дальше простой 5 месяцев: июнь–октябрь 2027.",
          "Техника и 131 человек простаивают. Это 50–60 млн."]:
    ws1.cell(row=rr,column=2,value="•  "+t).font=Font(size=10,color=RD)
    ws1.merge_cells(start_row=rr,start_column=2,end_row=rr,end_column=8)
    ws1.cell(row=rr,column=2).alignment=LFT
    rr += 1

# ============================ ЛИСТ 2: ДВА СЕЗОНА
ws2 = wb.create_sheet("2. Два сезона")
W2 = [
    ("1","Контракт, БГ, аванс 30 %","Асгард","489 млн",CONTRACT,D_AV,D("36000000"),F_A),
    ("2","Аванс 50 % кабель партия 1","Бикар","23,1 млн",D_AV+timedelta(days=3),
     D_AV+timedelta(days=3),CAB*D("0.5")*D("0.36"),F_S),
    ("3","Аванс 50 % кабель партия 2","Бикар","21,4 млн",date(2027,1,20),date(2027,1,20),
     CAB*D("0.5")*D("0.33"),F_S),
    ("4","Авансы субчикам 30 %","Бикар","96 + 96 млн",D_AV+timedelta(days=2),
     D_AV+timedelta(days=4),ZIM*D("0.3")+GNB*D("0.3"),F_B),
    ("5","Лизинг + мелкая техника","Бикар","126 млн",D_AV+timedelta(days=3),
     D_AV+timedelta(days=20),D("126000000"),F_B),
    ("6","Мобилизация","Бикар","40 млн",D_AV+timedelta(days=4),D_ST,D("40000000"),F_B),
    ("7","ПЕСОК: тралы на начало зимника","Бикар","5 732 мешка",
     D_AV+timedelta(days=5),D_ST+timedelta(days=25),D("9200000"),F_M),
    ("8","СЕЗОН 1: зимник 120 км, 2 бригады","Субподряд зимник","2 смены",
     D_ST,D_ST+timedelta(days=28),ZIM*D("0.5")/D("1.22"),F_Z),
    ("9","СЕЗОН 1: переправы 10 шт","Субподряд зимник","рубим лёд",
     D_ST+timedelta(days=5),D_ST+timedelta(days=30),D("11000000"),F_Z),
    ("10","СЕЗОН 1: траншея 90 км (2 бригады)","Бикар","2 смены",
     D_ST,D_ST+timedelta(days=70),D("140000000"),F_B),
    ("11","СЕЗОН 1: кабель 9 участков (КЛС1–9)","Бикар","партии 1 и 2",
     date(2027,2,8),date(2027,4,15),D("83000000"),F_S),
    ("12","СЕЗОН 1: ГНБ 16 переходов","Субподряд ГНБ","установки 100Т, 50Т",
     D_ST,D_ST+timedelta(days=130),GNB/D("1.22"),F_G),
    ("13","АКТЫ ПО УЧАСТКАМ: зимник, ГНБ, кабель","Бикар → Асгард","38 актов",
     date(2027,1,20),date(2027,5,20),D("0"),"C6E0B4"),
    ("14","ПРОСТОЙ: зимник растаял","—","июнь–октябрь",date(2027,6,1),date(2027,10,31),
     D("50000000"),F_R),
    ("15","СЕЗОН 2: зимник заново 120 км","Субподряд зимник","2 бригады",
     date(2027,11,1),date(2027,12,10),ZIM*D("0.5")/D("1.22"),F_Z),
    ("16","СЕЗОН 2: траншея 53 км","Бикар","2 смены",
     date(2027,11,1),date(2028,2,10),D("70000000"),F_B),
    ("17","СЕЗОН 2: кабель 5 участков (КЛС10–14)","Бикар","партия 3",
     date(2027,11,15),date(2028,2,28),D("45000000"),F_S),
    ("18","СЕЗОН 2: муфты, КИП, ПНР","Бикар","сварщики",
     date(2028,2,1),date(2028,5,15),D("89000000"),F_B),
    ("19","СЕЗОН 2: сдача объекта","Бикар","ИТР",
     date(2028,5,15),date(2028,5,31),D("30000000"),F_B),
]
s2 = (f"Сезон 1: {D_ST:%d.%m.%y} – 31.05.27 (зимник, 90 км траншеи, 9 участков кабеля) · "
      f"простой 5 мес · Сезон 2: 01.11.27 – 31.05.28")
rr2 = gant(ws2,"ВАРИАНТ 2: ДВА СЕЗОНА — ФИНИШ 31.05.2028",s2,W2,color_hdr="2E5395")
rr2 += 1
ws2.cell(row=rr2,column=2,value="ПЛЮСЫ И МИНУСЫ").font=BIG
rr2 += 1
for t,c in [("Зимник строим заново — 320 млн уже в цене, второй раз не платим",GN),
            ("Нет гонки. Темп нормальный, людей не надо 3 бригады",GN),
            ("Минус: простой 5 месяцев — 50–60 млн на содержание",RD),
            ("Минус: деньги приходят позже, касса напряжённее",RD),
            ("Минус: техника стоит, лизинговые платежи идут",RD)]:
    ws2.cell(row=rr2,column=2,value="•  "+t).font=Font(size=10,color=c)
    ws2.merge_cells(start_row=rr2,start_column=2,end_row=rr2,end_column=8)
    ws2.cell(row=rr2,column=2).alignment=LFT
    rr2 += 1

for s in wb.worksheets:
    s.page_setup.orientation="landscape"
    s.page_setup.paperSize=8
    s.page_setup.fitToWidth=1
    s.page_setup.fitToHeight=0
    s.sheet_properties.pageSetUpPr.fitToPage=True
    s.page_margins.left=0.2; s.page_margins.right=0.2
    s.page_margins.top=0.3; s.page_margins.bottom=0.3

wb.save(OUT)
print("Ганты готовы")
print(f"Лист 1: {len(W1)} работ")
print(f"Лист 2: {len(W2)} работ")
