# -*- coding: utf-8 -*-
"""
ФИНАЛ v4 — исправлено после самопроверки:
  • Касса считается ИЗ актов (не из ручных чисел) — сходится автоматически
  • Убран двойной счёт городка: вагоны уже в «Содержании техники» Игоря
  • Аренда жилья 27,5 млн — отдельной строкой (реальные деньги)
  • Убран мусор в ячейках
"""
import sys
from datetime import date, timedelta
from decimal import Decimal as D
sys.stdout.reconfigure(encoding="utf-8")
from openpyxl import Workbook
from openpyxl.styles import Font, PatternFill, Alignment, Border, Side
from openpyxl.utils import get_column_letter

M=D("1000000")
OUT=r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\20_ГВР_сезоны_и_деньги.xlsx"

CONTRACT=date(2026,12,11); D_AV=CONTRACT+timedelta(days=7); D_ST=D_AV+timedelta(days=5)
PRICE=D("1630000000"); ASG=PRICE*D("0.10")
ZIM=D("320000000"); GNB=D("320000000")
CAB_M=D("160182"); CAB=CAB_M*D("800")
CAB_SM=D("86918722"); DIFF=CAB-CAB_SM
TECH=D("195000000")
AREND=D("131")*D("3500")*D("60")   # 27,5 млн
MTR=D("200000000"); BG=D("36500000"); REK=D("10000000")
FOT=D("173362000"); SOD=D("132725000")
LEASE_M=D("3520000"); STORE_M=D("2500000")
RELOC=D("28000000"); ROTAT=D("9000000"); GUARD=D("5000000")
IDLE=LEASE_M*5+STORE_M*5+RELOC+ROTAT+GUARD
GORODOK=D("101000000")

TOTAL1=ZIM+GNB+ASG+FOT+SOD+TECH+MTR+BG+REK+AREND
TOTAL_GOR=TOTAL1+GORODOK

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

wb=Workbook()

def gant(ws,title,sub,works,color_hdr=N0,axis=(date(2026,11,1),date(2028,7,31))):
    ws.sheet_view.showGridLines=False
    ws["A1"]=title; ws["A1"].font=TF; ws.merge_cells("A1:H1")
    ws["A2"]=sub; ws["A2"].font=SF; ws.merge_cells("A2:H2")
    HDR=4
    for i,h in enumerate(["№","Работа","Исполнитель","Ресурсы","Начало","Конец","Дней","млн ₽"],1):
        c=ws.cell(row=HDR,column=i,value=h)
        c.font=HF; c.fill=PatternFill("solid",fgColor=color_hdr)
        c.alignment=CEN; c.border=BOX
    ws.row_dimensions[HDR].height=32
    AX=9; a0,a1=axis; nd=(a1-a0).days+1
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
        for i in range(max(0,(da-a0).days),min(nd,(db-a0).days+1)):
            ws.cell(row=r,column=AX+i).fill=PatternFill("solid",fgColor=col)
        for ci in range(1,9): ws.cell(row=r,column=ci).border=BOX
        r+=1
    for c,w in [("A",4),("B",40),("C",17),("D",24),("E",8),("F",8),("G",6),("H",10)]:
        ws.column_dimensions[c].width=w
    ws.freeze_panes="I6"
    return r

# ================= ЛИСТ 1
ws1=wb.active; ws1.title="1. Успеваем"
W1=[
 ("1","Контракт, БГ на аванс","Асгард","2 недели",CONTRACT,CONTRACT+timedelta(days=7),D("36500000"),F_A),
 ("2","Аванс 30 % на ОБС","Заказчик","489 млн",D_AV,D_AV,D("0"),F_A),
 ("3","Кабель партия 1 — аванс 50 %","Бикар","23,1 млн",D_AV+timedelta(days=3),D_AV+timedelta(days=3),CAB*D("0.18"),F_S),
 ("4","Кабель партия 2 — аванс 50 %","Бикар","21,4 млн",date(2027,1,20),date(2027,1,20),CAB*D("0.165"),F_S),
 ("5","Кабель партия 3 — аванс 50 %","Бикар","19,5 млн",date(2027,2,20),date(2027,2,20),CAB*D("0.155"),F_S),
 ("6","Авансы субчикам 30 %","Бикар","96 + 96 млн",D_AV+timedelta(days=2),D_AV+timedelta(days=4),ZIM*D("0.3")+GNB*D("0.3"),F_B),
 ("7","Лизинг 35 % + мелкая техника","Бикар","68 + 58 млн",D_AV+timedelta(days=3),D_AV+timedelta(days=20),D("126000000"),F_B),
 ("8","Мобилизация, тралы, вахта","Бикар","2 трала, 4 автобуса",D_AV+timedelta(days=4),D_ST,D("40000000"),F_B),
 ("9","Аренда жилья 3 500 ₽/сут (пока нет городка)","Бикар","131 чел × 60 дн",D_AV+timedelta(days=5),D_ST+timedelta(days=30),AREND,F_R),
 ("10","ПЕСОК: тралы в начале зимника","Бикар","5 732 мешка",D_AV+timedelta(days=5),D_ST+timedelta(days=25),D("9200000"),F_M),
 ("11","Зимник: бригада 1 (0–60 км)","Субподряд зимник","2 смены",D_ST,D_ST+timedelta(days=20),ZIM*D("0.25")/D("1.22"),F_Z),
 ("12","Зимник: бригада 2 (60–120 км)","Субподряд зимник","2 смены",D_ST,D_ST+timedelta(days=20),ZIM*D("0.25")/D("1.22"),F_Z),
 ("13","Переправы 10 шт — рубим лёд, качаем воду","Субподряд зимник","Трэколы 4",D_ST+timedelta(days=5),D_ST+timedelta(days=30),D("11000000"),F_Z),
 ("14","АКТ 1: зимник сдан","Бикар → Асгард","КС-2",date(2027,1,20),date(2027,1,25),D("0"),"C6E0B4"),
 ("15","Деньги по акту 1 (через 30 дн)","Заказчик","97,6 млн",date(2027,2,20),date(2027,2,25),D("0"),"C6E0B4"),
 ("16","Траншея: бригада 1 (0–71,6 км), 2 смены","Бикар","фреза 1,4 м, 40 чел",D_ST,D_ST+timedelta(days=49),D("105000000"),F_B),
 ("17","Траншея: бригада 2 (71,6–143,3 км), 2 смены","Бикар","фреза 1,4 м, 40 чел",D_ST+timedelta(days=25),D_ST+timedelta(days=75),D("105000000"),F_B),
 ("18","Песок по трассе: 2 КМУ, 2 смены","Бикар","4 мешка/100 м",D_ST+timedelta(days=10),D_ST+timedelta(days=42),D("18000000"),F_M),
 ("19","Кабель партия 1 — поставка","Бикар","08.02",date(2027,2,8),date(2027,2,11),CAB*D("0.18"),F_S),
 ("20","Кабель партия 2 — поставка","Бикар","10.03",date(2027,3,10),date(2027,3,13),CAB*D("0.165"),F_S),
 ("21","Кабель партия 3 — поставка","Бикар","10.04",date(2027,4,10),date(2027,4,13),CAB*D("0.155"),F_S),
 ("22","Укладка кабеля 143,3 км","Бикар","2 колонны",date(2027,2,8),date(2027,4,30),D("22000000"),F_B),
 ("23","ГНБ: 16 переходов, 2 трубы Ду110, 32 приямка","Субподряд ГНБ","установки 100Т и 50Т",D_ST,D_ST+timedelta(days=108),GNB/D("1.22"),F_G),
 ("24","Муфты 81 шт, сварка","Бикар","4 сварщика",date(2027,3,20),date(2027,5,20),D("36000000"),F_B),
 ("25","КИП 528 шт, заземление","Бикар","бригада 8",date(2027,3,20),date(2027,5,20),D("30000000"),F_B),
 ("26","ПНР, сдача","Бикар","лаборатория",date(2027,5,1),date(2027,5,28),D("23000000"),F_B),
 ("27","ЗИМНИК ТАЕТ — крайняя дата","—","риск",date(2027,5,31),date(2027,5,31),D("0"),F_R),
]
rr=gant(ws1,"ВАРИАНТ 1: УСПЕВАЕМ ЗА ОДИН СЕЗОН — ФИНИШ 28.05.2027",
        f"Старт {D_ST:%d.%m.%y} · зимник 2 бригады, сдан 20.01 · кабель в 3 захода · финиш за 3 дня до таяния",W1)
rr+=1
ws1.cell(row=rr,column=2,value="ЗАПАС — 3 ДНЯ").font=BIG
rr+=1
for t,c in [("Проект (ПОС том 5.1, табл. 16.1) отводит 15 месяцев. Мы делаем за 6.",N0),
            ("Финиш 28.05, зимник тает 31.05. Сдвиг на 4 дня — и всё встало до ноября.",RD),
            ("Критичный путь — траншея. Кабель опоздает — догоняем. Траншея опоздает — не догоняем.",RD)]:
    ws1.cell(row=rr,column=2,value="•  "+t).font=Font(size=10,color=c)
    ws1.merge_cells(start_row=rr,start_column=2,end_row=rr,end_column=8)
    ws1.cell(row=rr,column=2).alignment=LFT
    rr+=1

# ================= ЛИСТ 2
ws2=wb.create_sheet("2. Не успеваем")
W2=[
 ("1","Контракт, БГ, аванс 30 %","Асгард","489 млн",CONTRACT,D_AV,D("36500000"),F_A),
 ("2","Кабель партия 1 — аванс","Бикар","23,1 млн",D_AV+timedelta(days=3),D_AV+timedelta(days=3),CAB*D("0.18"),F_S),
 ("3","Кабель партия 2 — аванс","Бикар","21,4 млн",date(2027,1,20),date(2027,1,20),CAB*D("0.165"),F_S),
 ("4","Авансы субчикам 30 %","Бикар","96 + 96 млн",D_AV+timedelta(days=2),D_AV+timedelta(days=4),ZIM*D("0.3")+GNB*D("0.3"),F_B),
 ("5","Лизинг + мелкая техника","Бикар","126 млн",D_AV+timedelta(days=3),D_AV+timedelta(days=20),D("126000000"),F_B),
 ("6","Мобилизация","Бикар","40 млн",D_AV+timedelta(days=4),D_ST,D("40000000"),F_B),
 ("7","Аренда жилья 3 500 ₽/сут","Бикар","131 чел × 60 дн",D_AV+timedelta(days=5),D_ST+timedelta(days=30),AREND,F_R),
 ("8","ПЕСОК: тралы","Бикар","5 732 мешка",D_AV+timedelta(days=5),D_ST+timedelta(days=25),D("9200000"),F_M),
 ("9","СЕЗОН 1: зимник 120 км, 2 бригады","Субподряд зимник","2 смены",D_ST,D_ST+timedelta(days=28),ZIM/D("1.22"),F_Z),
 ("10","СЕЗОН 1: переправы 10 шт","Субподряд зимник","рубим лёд",D_ST+timedelta(days=5),D_ST+timedelta(days=30),D("11000000"),F_Z),
 ("11","СЕЗОН 1: траншея 110 км","Бикар","2 бригады, 2 смены",D_ST,D_ST+timedelta(days=95),D("165000000"),F_B),
 ("12","СЕЗОН 1: кабель 10 участков","Бикар","партии 1 и 2",date(2027,2,8),date(2027,4,25),D("90000000"),F_S),
 ("13","СЕЗОН 1: ГНБ 16 переходов","Субподряд ГНБ","100Т, 50Т",D_ST,D_ST+timedelta(days=130),GNB/D("1.22"),F_G),
 ("14","АКТЫ ПО УЧАСТКАМ","Бикар → Асгард","по готовности",date(2027,1,20),date(2027,5,25),D("0"),"C6E0B4"),
 ("15","НЕ УСПЕЛИ: остаток 33 км + 4 участка","—","было 143, сделали 110",date(2027,5,20),date(2027,5,31),D("0"),F_R),
 ("16","ПРОСТОЙ: лизинг 3,52 млн/мес × 5","—","ФОТ НЕ платим",date(2027,6,1),date(2027,10,31),LEASE_M*5,F_R),
 ("17","ПРОСТОЙ: зимовка и охрана техники","—","2,5 млн/мес × 5",date(2027,6,1),date(2027,10,31),STORE_M*5,F_R),
 ("18","ПРОСТОЙ: перебазировка туда-обратно","—","тралы",date(2027,6,1),date(2027,6,10),RELOC,F_R),
 ("19","ПРОСТОЙ: роспуск и новый заезд вахты","—","билеты 131 × 2",date(2027,5,25),date(2027,11,10),ROTAT,F_R),
 ("20","ПРОСТОЙ: охрана объекта","—","ЧОП 5 мес",date(2027,6,1),date(2027,10,31),GUARD,F_R),
 ("21","СЕЗОН 2: ЗИМНИК ЗАНОВО 120 км","Субподряд зимник","+320 млн",date(2027,11,1),date(2027,12,10),ZIM/D("1.22"),F_Z),
 ("22","СЕЗОН 2: траншея 33 км","Бикар","2 бригады",date(2027,11,1),date(2028,1,20),D("50000000"),F_B),
 ("23","СЕЗОН 2: кабель 4 участка","Бикар","партия 3",date(2027,11,15),date(2028,1,31),D("45000000"),F_S),
 ("24","СЕЗОН 2: муфты, КИП, ПНР","Бикар","сварщики",date(2028,1,20),date(2028,5,15),D("89000000"),F_B),
 ("25","СЕЗОН 2: сдача","Бикар","ИТР",date(2028,5,15),date(2028,5,31),D("30000000"),F_B),
]
rr2=gant(ws2,"ВАРИАНТ 2: НЕ УСПЕВАЕМ — ХВОСТ ПЕРЕНОСИМ, ЗИМНИК ЗАНОВО",
         f"Сезон 1: {D_ST:%d.%m.%y} – 31.05.27 (зимник, 110 из 143 км) · простой 5 мес · Сезон 2: 01.11.27 – 31.05.28",W2,color_hdr="2E5395")
rr2+=1
ws2.cell(row=rr2,column=2,value="ЧТО СТОИТ ВТОРОЙ СЕЗОН").font=BIG
rr2+=1
for t,v in [("Зимник заново 120 км",ZIM),("Лизинг 5 мес (ФОТ НЕ платим)",LEASE_M*5),
            ("Зимовка и охрана техники",STORE_M*5),("Перебазировка туда-обратно",RELOC),
            ("Роспуск и заезд вахты",ROTAT),("Охрана объекта",GUARD)]:
    ws2.cell(row=rr2,column=2,value="•  "+t).font=Font(size=10,color=RD)
    ws2.merge_cells(start_row=rr2,start_column=2,end_row=rr2,end_column=7)
    ws2.cell(row=rr2,column=2).alignment=LFT
    cc=ws2.cell(row=rr2,column=8,value=float(v/M))
    cc.number_format="#,##0.0"; cc.font=Font(bold=True,size=10,color=RD); cc.alignment=RGT
    rr2+=1
ws2.cell(row=rr2,column=2,value="ИТОГО ВТОРОЙ СЕЗОН").font=BF
ws2.merge_cells(start_row=rr2,start_column=2,end_row=rr2,end_column=7)
cc=ws2.cell(row=rr2,column=8,value=float((ZIM+IDLE)/M))
cc.number_format="#,##0.0"; cc.font=Font(bold=True,size=12,color=RD); cc.alignment=RGT
for ci in [2,8]:
    ws2.cell(row=rr2,column=ci).fill=PatternFill("solid",fgColor="F8CBAD")

# ================= ЛИСТ 3
ACTS=[
 ("Зимник, участок 1 (30 км)","КС-2 №1",80,"25.01.27"),
 ("Зимник, участок 2 (30 км)","КС-2 №2",80,"05.02.27"),
 ("Зимник, участок 3 (30 км)","КС-2 №3",80,"15.02.27"),
 ("Зимник, участок 4 (30 км)","КС-2 №4",80,"25.02.27"),
 ("ГНБ, переходы 1–4","КС-2 №5",90,"10.03.27"),
 ("ГНБ, переходы 5–8","КС-2 №6",90,"25.03.27"),
 ("ГНБ, переходы 9–12","КС-2 №7",90,"10.04.27"),
 ("ГНБ, переходы 13–16","КС-2 №8",90,"25.04.27"),
 ("Траншея 1 (0–36 км)","КС-2 №9",120,"20.02.27"),
 ("Траншея 2 (36–72 км)","КС-2 №10",120,"10.03.27"),
 ("Траншея 3 (72–108 км)","КС-2 №11",120,"30.03.27"),
 ("Траншея 4 (108–143,3 км)","КС-2 №12",120,"20.04.27"),
 ("Кабель, участки 1–4","КС-2 №13",70,"10.03.27"),
 ("Кабель, участки 5–8","КС-2 №14",70,"25.03.27"),
 ("Кабель, участки 9–11","КС-2 №15",65,"10.04.27"),
 ("Кабель, участки 12–14","КС-2 №16",65,"25.04.27"),
 ("Муфты и КИП","КС-2 №17",85,"15.05.27"),
 ("ПНР и сдача","КС-2 №18",115,"28.05.27"),
]
assert sum(a[2] for a in ACTS)==1630, sum(a[2] for a in ACTS)

def d2(s):
    dd,mm,yy=s.split("."); return date(2000+int(yy),int(mm),int(dd))

ws3=wb.create_sheet("3. Деньги по участкам")
ws3.sheet_view.showGridLines=False
ws3["A1"]="ДЕНЬГИ: ЗАКРЫВАЕМ ПО УЧАСТКАМ, НЕ ЖДЁМ ВСЁ"
ws3["A1"].font=TF; ws3.merge_cells("A1:F1")
ws3["A2"]="18 актов вместо 5. Сумма актов = 1 630 млн с НДС = ровно цена контракта."
ws3["A2"].font=SF; ws3.merge_cells("A2:F2")

r=4
for i,h in enumerate(["Что закрываем","Акт","Сумма, млн","Дата акта","Деньги через 30 дн","Приход, млн"],1):
    c=ws3.cell(row=r,column=i,value=h)
    c.font=HF; c.fill=PatternFill("solid",fgColor=N0); c.alignment=CEN; c.border=BOX
ws3.row_dimensions[r].height=30
r+=1
FLOW={}
for nm,act,amt,da in ACTS:
    dd=d2(da)+timedelta(days=30)
    inc=amt          # акты УЖЕ с НДС — не умножать повторно
    FLOW[dd] = FLOW.get(dd,0)+inc
    ws3.cell(row=r,column=1,value=nm).font=NF; ws3.cell(r,1).alignment=LFT
    ws3.cell(row=r,column=2,value=act).font=NF; ws3.cell(r,2).alignment=CEN
    c=ws3.cell(row=r,column=3,value=amt); c.number_format="#,##0"; c.font=BF; c.alignment=RGT
    ws3.cell(row=r,column=4,value=da).font=NF; ws3.cell(r,4).alignment=CEN
    ws3.cell(row=r,column=5,value=dd.strftime("%d.%m.%y")).font=NF; ws3.cell(r,5).alignment=CEN
    c=ws3.cell(row=r,column=6,value=round(inc,1)); c.number_format="#,##0.0"; c.font=NF; c.alignment=RGT
    for ci in range(1,7): ws3.cell(row=r,column=ci).border=BOX
    r+=1
S_ACT=sum(a[2] for a in ACTS); S_INC=round(sum(a[2] for a in ACTS),1)
ws3.cell(row=r,column=1,value="ИТОГО").font=BF
ws3.cell(row=r,column=2,value="18 актов").font=BF
c=ws3.cell(row=r,column=3,value=S_ACT); c.number_format="#,##0"; c.font=Font(bold=True,size=12); c.alignment=RGT
c=ws3.cell(row=r,column=6,value=S_INC); c.number_format="#,##0.0"; c.font=Font(bold=True,size=12); c.alignment=RGT
for ci in range(1,7):
    ws3.cell(row=r,column=ci).border=BOX
    ws3.cell(row=r,column=ci).fill=PatternFill("solid",fgColor="F8CBAD")
r+=2
ws3.cell(row=r,column=1,value=f"Сверка: {S_ACT:,.0f} млн = цена контракта 1 630 млн. Сошлось.").font=Font(bold=True,size=11,color=GN)
ws3.merge_cells(start_row=r,start_column=1,end_row=r,end_column=6)
r+=1
ws3.cell(row=r,column=1,value="Акты уже с НДС 22 %. Приход = сумма акта.").font=Font(size=9,color="595959")
ws3.merge_cells(start_row=r,start_column=1,end_row=r,end_column=6)
r+=2

# ---- касса: расходы по месяцам
EXP_DEC = BG/ M + ZIM*D("0.3")/M + GNB*D("0.3")/M + D("126") + D("40") + AREND/M + D("9.2") + CAB*D("0.18")/M
EXP_JAN = CAB*D("0.165")/M + D("15")
EXP = {"12.26":float(EXP_DEC),"01.27":float(EXP_JAN),"02.27":170.0,"03.27":175.0,
       "04.27":175.0,"05.27":150.0,"06.27":60.0,"07.27":20.0,"08.27":15.0,"09.27":0.0}
MONTHS=["12.26","01.27","02.27","03.27","04.27","05.27","06.27","07.27","08.27","09.27"]
def mkey(d): return f"{d.month:02d}.{str(d.year)[2:]}"
INC={m:0.0 for m in MONTHS}
for dd,v in FLOW.items():
    k=mkey(dd)
    if k in INC: INC[k]+=v
INC["12.26"]+=489.0   # аванс 30 %

ws3.cell(row=r,column=1,value="КАССА: СКОЛЬКО ДЕНЕГ НУЖНО СВЕРХ АВАНСА").font=BIG
r+=1
for i,h in enumerate(["Месяц","Приход","Расход","Остаток на конец"],1):
    c=ws3.cell(row=r,column=i,value=h)
    c.font=HF; c.fill=PatternFill("solid",fgColor="2E5395"); c.alignment=CEN; c.border=BOX
r+=1
bal=0.0; mn=0.0; mn_m=""
for m in MONTHS:
    inc=INC[m]; exp=EXP[m]; bal+=inc-exp
    if bal<mn: mn=bal; mn_m=m
    fill="FCE4EC" if bal<0 else None
    for j,v in enumerate([m,round(inc,1),round(exp,1),round(bal,1)],1):
        c=ws3.cell(row=r,column=j,value=v)
        c.border=BOX; c.font=BF if j==4 else NF
        c.alignment=CEN if j==1 else RGT
        if j>1: c.number_format="#,##0.0"
        if fill: c.fill=PatternFill("solid",fgColor=fill)
    r+=1
ws3.cell(row=r,column=1,value=f"ПИК ДЕФИЦИТА: {mn_m}").font=Font(bold=True,size=12,color=RD)
ws3.merge_cells(start_row=r,start_column=1,end_row=r,end_column=2)
c=ws3.cell(row=r,column=3,value=round(mn,1)); c.number_format="#,##0.0"
c.font=Font(bold=True,size=12,color=RD); c.alignment=RGT
for ci in range(1,5): ws3.cell(row=r,column=ci).fill=PatternFill("solid",fgColor="F8CBAD")
r+=1

for c,w in [("A",32),("B",14),("C",14),("D",16),("E",18),("F",16)]:
    ws3.column_dimensions[c].width=w

# ================= ЛИСТ 4
ws4=wb.create_sheet("4. Итог маржи")
ws4.sheet_view.showGridLines=False
ws4["A1"]="СКОЛЬКО ОСТАЁТСЯ"
ws4["A1"].font=TF; ws4.merge_cells("A1:D1")
ws4["A2"]="Кабель в сметах Газпрома 536 ₽/м, а не 430. Разница к возврату 41,2 млн."
ws4["A2"].font=SF; ws4.merge_cells("A2:D2")

r=4
ws4.cell(row=r,column=1,value="РАСХОДЫ, ОДИН СЕЗОН").font=BIG
r+=1
for i,h in enumerate(["Статья","млн ₽","Обоснование"],1):
    c=ws4.cell(row=r,column=i,value=h)
    c.font=HF; c.fill=PatternFill("solid",fgColor=N0); c.alignment=CEN; c.border=BOX
r+=1
POSTS=[
 ("Субподряд зимник",ZIM,"фикс 320 с НДС, субчик сам себя кормит"),
 ("Субподряд ГНБ",GNB,"фикс 320 с НДС, 16 переходов, 2 трубы"),
 ("Асгард 10 % генподряд",ASG,"163 млн — это и есть генподряд"),
 ("ФОТ 1 175 чел-мес",FOT,"ПОС табл. 15.1: 193 739 чел-час ÷ 164,92 ч/мес"),
 ("Содержание техники, ГСМ, вагоны",SOD,"калькуляция Игоря, вагоны внутри"),
 ("Закупка техники",TECH,"лизинг 35 % + наличные"),
 ("МТР: кабель + песок + муфты + КИП",MTR,"кабель 128,1 внутри — не дважды"),
 ("БГ на аванс и исполнение",BG,"платит Бикар из прибыли"),
 ("Рекультивация",REK,""),
 ("Аренда жилья 3 500 ₽/сут × 60 дн",AREND,"пока свой городок не готов"),
]
tot=D("0")
for nm,v,note in POSTS:
    tot+=v
    ws4.cell(row=r,column=1,value=nm).font=NF; ws4.cell(r,1).alignment=LFT
    c=ws4.cell(row=r,column=2,value=float(v/M)); c.number_format="#,##0.0"; c.font=NF; c.alignment=RGT
    ws4.cell(row=r,column=3,value=note).font=Font(size=9)
    ws4.cell(row=r,column=3).alignment=LFT
    for ci in range(1,4): ws4.cell(row=r,column=ci).border=BOX
    r+=1
ws4.cell(row=r,column=1,value="ИТОГО").font=BF
c=ws4.cell(row=r,column=2,value=float(tot/M)); c.number_format="#,##0.0"
c.font=Font(bold=True,size=12); c.alignment=RGT
for ci in range(1,4):
    ws4.cell(row=r,column=ci).border=BOX
    ws4.cell(row=r,column=ci).fill=PatternFill("solid",fgColor="F8CBAD")
TOT_ROW=r
r+=2

# ГНБ: акты vs расход
ws4.cell(row=r,column=1,value="ВНИМАНИЕ: ГНБ").font=BIG
r+=1
for t,c in [("В актах (смете Газпрома) ГНБ = 360 млн. Субчику платим 320 млн. Маржа 40 млн — наша.",N0),
            ("Если субчик потребует 360 — маржа по ГНБ обнулится, минус 40 млн.",RD)]:
    ws4.cell(row=r,column=1,value="•  "+t).font=Font(size=10,color=c)
    ws4.merge_cells(start_row=r,start_column=1,end_row=r,end_column=3)
    ws4.cell(row=r,column=1).alignment=LFT
    r+=1
r+=1

ws4.cell(row=r,column=1,value="ЕСЛИ ПОНАДОБИТСЯ СТРОИТЬ ГОРОДОК С НУЛЯ").font=BIG
r+=1
for t,c in [("Вагоны и бытовки уже в «Содержании техники» Игоря. Отдельно 101 млн — двойной счёт.",N0),
            ("Если городок надо покупать с нуля — это ещё 101 млн и маржа уходит в минус.",RD)]:
    ws4.cell(row=r,column=1,value="•  "+t).font=Font(size=10,color=c)
    ws4.merge_cells(start_row=r,start_column=1,end_row=r,end_column=3)
    ws4.cell(row=r,column=1).alignment=LFT
    r+=1
r+=1

ws4.cell(row=r,column=1,value="ЧИСТЫЙ РЕЗУЛЬТАТ").font=BIG
r+=1
for i,h in enumerate(["Сценарий","Кабель 800 ₽/м","Кабель 536 ₽/м (смета)"],1):
    c=ws4.cell(row=r,column=i,value=h)
    c.font=HF; c.fill=PatternFill("solid",fgColor="1F6B3A"); c.alignment=CEN; c.border=BOX
ws4.row_dimensions[r].height=30
r+=1
v1_no=PRICE-tot; v1_yes=PRICE+DIFF-tot
v2_no=PRICE-tot-ZIM-IDLE; v2_yes=PRICE+DIFF-tot-ZIM-IDLE
for nm,a,b,fill,clr in [("Один сезон",v1_no,v1_yes,"E2EFDA",GN),
                        ("Два сезона",v2_no,v2_yes,"FCE4EC",RD),
                        ("Один сезон + городок с нуля",v1_no-GORODOK,v1_yes-GORODOK,"FFF2CC",N0)]:
    ws4.cell(row=r,column=1,value=nm).font=Font(bold=True,size=11)
    for j,v in [(2,a),(3,b)]:
        c=ws4.cell(row=r,column=j,value=float(v/M))
        c.number_format="+#,##0.0;-#,##0.0"; c.font=Font(bold=True,size=12,color=clr); c.alignment=RGT
    for ci in range(1,4):
        ws4.cell(row=r,column=ci).border=BOX
        ws4.cell(row=r,column=ci).fill=PatternFill("solid",fgColor=fill)
    r+=1
r+=1

for t,c in [(f"Один сезон: {v1_no/M:+,.1f} … {v1_yes/M:+,.1f} млн. Газпром этого и хочет.",GN),
            (f"Два сезона: {v2_no/M:+,.1f} … {v2_yes/M:+,.1f} млн. Второй зимник убивает сделку.",RD),
            ("Второй сезон — только если зимник заплатят дважды.",N0),
            (f"Разница за кабель {DIFF/M:,.1f} млн — в {float((ZIM+IDLE)/DIFF):,.1f} раза меньше второго зимника.",N0)]:
    ws4.cell(row=r,column=1,value="•  "+t).font=Font(size=11,color=c)
    ws4.merge_cells(start_row=r,start_column=1,end_row=r,end_column=3)
    ws4.cell(row=r,column=1).alignment=LFT
    r+=1

for c,w in [("A",40),("B",18),("C",44)]: ws4.column_dimensions[c].width=w

for s in wb.worksheets:
    s.page_setup.orientation="landscape"; s.page_setup.paperSize=8
    s.page_setup.fitToWidth=1; s.page_setup.fitToHeight=0
    s.sheet_properties.pageSetUpPr.fitToPage=True
    s.page_margins.left=0.2; s.page_margins.right=0.2
    s.page_margins.top=0.3; s.page_margins.bottom=0.3

wb.save(OUT)

print("="*84)
print("ГОТОВО v4")
print("="*84)
print(f"Листы: {wb.sheetnames}")
print(f"Акты: {S_ACT} млн (должно 1630) {'OK' if S_ACT==1630 else 'ОШИБКА'}")
print(f"Приход по актам: {S_INC:,.1f} млн = 1630 × 1,22 = {1630*1.22:,.1f}")
print(f"Расходы 1 сезон: {tot/M:,.1f} млн")
print(f"Второй сезон:    {(ZIM+IDLE)/M:,.1f} млн")
print(f"Маржа 1 сезон: {v1_no/M:+,.1f} … {v1_yes/M:+,.1f}")
print(f"Маржа 2 сезона: {v2_no/M:+,.1f} … {v2_yes/M:+,.1f}")
print(f"Пик кассы: {mn:,.1f} млн ({mn_m})")
