# -*- coding: utf-8 -*-
"""
ФИНАЛЬНЫЙ ФАЙЛ — собирается с нуля, без дублей.
4 листа. Все суммы сверены.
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

# ============ 1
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
 ("9","АРЕНДА ЖИЛЬЯ 3 500 ₽/сут (Фаза 1)","Бикар","131 чел × 60 дн",D_AV+timedelta(days=5),D_ST+timedelta(days=30),AREND,F_R),
 ("10","Городок ВЗиС: 2 площадки по 1,5 га","Бикар","50 моб. зданий",D_AV+timedelta(days=10),D_ST+timedelta(days=40),GORODOK,F_R),
 ("11","ПЕСОК: тралы в начале зимника","Бикар","5 732 мешка",D_AV+timedelta(days=5),D_ST+timedelta(days=25),D("9200000"),F_M),
 ("12","Зимник: бригада 1 (ПК 0–600)","Субподряд зимник","2 смены",D_ST,D_ST+timedelta(days=20),ZIM*D("0.25")/D("1.22"),F_Z),
 ("13","Зимник: бригада 2 (ПК 600–1200)","Субподряд зимник","2 смены",D_ST,D_ST+timedelta(days=20),ZIM*D("0.25")/D("1.22"),F_Z),
 ("14","Переправы 10 шт — рубим лёд, качаем воду","Субподряд зимник","Трэколы 4",D_ST+timedelta(days=5),D_ST+timedelta(days=30),D("11000000"),F_Z),
 ("15","АКТ 1: зимник сдан","Бикар → Асгард","КС-2",date(2027,1,20),date(2027,1,25),D("0"),"C6E0B4"),
 ("16","Деньги по акту 1 (отставание 30 дн)","Заказчик","30 дн",date(2027,2,20),date(2027,2,25),D("0"),"C6E0B4"),
 ("17","Траншея: бригада 1 (ПК 0–7165), 2 смены","Бикар","фреза 1,4 м, 40 чел",D_ST,D_ST+timedelta(days=49),D("105000000"),F_B),
 ("18","Траншея: бригада 2 (ПК 7165–14330), 2 смены","Бикар","фреза 1,4 м, 40 чел",D_ST+timedelta(days=25),D_ST+timedelta(days=75),D("105000000"),F_B),
 ("19","Песок по трассе: 2 КМУ, 2 смены","Бикар","4 мешка/100 м",D_ST+timedelta(days=10),D_ST+timedelta(days=42),D("18000000"),F_M),
 ("20","Кабель партия 1 — поставка","Бикар","08.02",date(2027,2,8),date(2027,2,11),CAB*D("0.18"),F_S),
 ("21","Кабель партия 2 — поставка","Бикар","10.03",date(2027,3,10),date(2027,3,13),CAB*D("0.165"),F_S),
 ("22","Кабель партия 3 — поставка","Бикар","10.04",date(2027,4,10),date(2027,4,13),CAB*D("0.155"),F_S),
 ("23","Укладка кабеля 143,3 км","Бикар","2 колонны",date(2027,2,8),date(2027,4,30),D("22000000"),F_B),
 ("24","ГНБ: 16 переходов, 2 трубы Ду110, 32 приямка","Субподряд ГНБ","установки 100Т и 50Т",D_ST,D_ST+timedelta(days=108),GNB/D("1.22"),F_G),
 ("25","Муфты 81 шт, сварка","Бикар","4 сварщика",date(2027,3,20),date(2027,5,20),D("36000000"),F_B),
 ("26","КИП 528 шт, заземление","Бикар","бригада 8",date(2027,3,20),date(2027,5,20),D("30000000"),F_B),
 ("27","ПНР, сдача","Бикар","лаборатория",date(2027,5,1),date(2027,5,28),D("23000000"),F_B),
 ("28","ЗИМНИК ТАЕТ — крайняя дата","—","риск",date(2027,5,31),date(2027,5,31),D("0"),F_R),
]
rr=gant(ws1,"ВАРИАНТ 1: УСПЕВАЕМ ЗА ОДИН СЕЗОН — ФИНИШ 28.05.2027",
        f"Старт {D_ST:%d.%m.%y} · зимник 2 бригады, сдан 20.01 · кабель в 3 захода · финиш за 3 дня до таяния",W1)
rr+=1
ws1.cell(row=rr,column=2,value="ЗАПАС — 3 ДНЯ").font=BIG
rr+=1
for t,c in [("Проект (ПОС) отводит 15 месяцев. Мы делаем за 6 — вдвое быстрее норматива.",N0),
            ("Финиш 28.05, зимник тает 31.05. Сдвиг на 4 дня — и всё встало.",RD),
            ("Критичный путь — траншея. Кабель опоздает — догоняем. Траншея опоздает — не догоняем.",RD)]:
    ws1.cell(row=rr,column=2,value="•  "+t).font=Font(size=10,color=c)
    ws1.merge_cells(start_row=rr,start_column=2,end_row=rr,end_column=8)
    ws1.cell(row=rr,column=2).alignment=LFT
    rr+=1

# ============ 2
ws2=wb.create_sheet("2. Не успеваем")
W2=[
 ("1","Контракт, БГ, аванс 30 %","Асгард","489 млн",CONTRACT,D_AV,D("36500000"),F_A),
 ("2","Кабель партия 1 — аванс","Бикар","23,1 млн",D_AV+timedelta(days=3),D_AV+timedelta(days=3),CAB*D("0.18"),F_S),
 ("3","Кабель партия 2 — аванс","Бикар","21,4 млн",date(2027,1,20),date(2027,1,20),CAB*D("0.165"),F_S),
 ("4","Авансы субчикам 30 %","Бикар","96 + 96 млн",D_AV+timedelta(days=2),D_AV+timedelta(days=4),ZIM*D("0.3")+GNB*D("0.3"),F_B),
 ("5","Лизинг + мелкая техника","Бикар","126 млн",D_AV+timedelta(days=3),D_AV+timedelta(days=20),D("126000000"),F_B),
 ("6","Мобилизация","Бикар","40 млн",D_AV+timedelta(days=4),D_ST,D("40000000"),F_B),
 ("7","АРЕНДА ЖИЛЬЯ 3 500 ₽/сут","Бикар","131 чел × 60 дн",D_AV+timedelta(days=5),D_ST+timedelta(days=30),AREND,F_R),
 ("8","Городок ВЗиС 2 площадки","Бикар","50 моб. зданий",D_AV+timedelta(days=10),D_ST+timedelta(days=40),GORODOK,F_R),
 ("9","ПЕСОК: тралы","Бикар","5 732 мешка",D_AV+timedelta(days=5),D_ST+timedelta(days=25),D("9200000"),F_M),
 ("10","СЕЗОН 1: зимник 120 км, 2 бригады","Субподряд зимник","2 смены",D_ST,D_ST+timedelta(days=28),ZIM/D("1.22"),F_Z),
 ("11","СЕЗОН 1: переправы 10 шт","Субподряд зимник","рубим лёд",D_ST+timedelta(days=5),D_ST+timedelta(days=30),D("11000000"),F_Z),
 ("12","СЕЗОН 1: траншея 110 км","Бикар","2 бригады, 2 смены",D_ST,D_ST+timedelta(days=95),D("165000000"),F_B),
 ("13","СЕЗОН 1: кабель 10 участков","Бикар","партии 1 и 2",date(2027,2,8),date(2027,4,25),D("90000000"),F_S),
 ("14","СЕЗОН 1: ГНБ 16 переходов","Субподряд ГНБ","100Т, 50Т",D_ST,D_ST+timedelta(days=130),GNB/D("1.22"),F_G),
 ("15","АКТЫ ПО УЧАСТКАМ","Бикар → Асгард","по готовности",date(2027,1,20),date(2027,5,25),D("0"),"C6E0B4"),
 ("16","НЕ УСПЕЛИ: остаток 33 км + 4 участка","—","ПК 11000–14330",date(2027,5,20),date(2027,5,31),D("0"),F_R),
 ("17","ПРОСТОЙ: лизинг 3,52 млн/мес","—","ФОТ НЕ платим",date(2027,6,1),date(2027,10,31),LEASE_M*5,F_R),
 ("18","ПРОСТОЙ: зимовка и охрана техники","—","2,5 млн/мес",date(2027,6,1),date(2027,10,31),STORE_M*5,F_R),
 ("19","ПРОСТОЙ: перебазировка туда-обратно","—","тралы",date(2027,6,1),date(2027,6,10),RELOC,F_R),
 ("20","ПРОСТОЙ: роспуск и новый заезд вахты","—","билеты",date(2027,5,25),date(2027,11,10),ROTAT,F_R),
 ("21","ПРОСТОЙ: охрана объекта","—","ЧОП",date(2027,6,1),date(2027,10,31),GUARD,F_R),
 ("22","СЕЗОН 2: ЗИМНИК ЗАНОВО 120 км","Субподряд зимник","+320 млн",date(2027,11,1),date(2027,12,10),ZIM/D("1.22"),F_Z),
 ("23","СЕЗОН 2: траншея 33 км","Бикар","2 бригады",date(2027,11,1),date(2028,1,20),D("50000000"),F_B),
 ("24","СЕЗОН 2: кабель 4 участка","Бикар","партия 3",date(2027,11,15),date(2028,1,31),D("45000000"),F_S),
 ("25","СЕЗОН 2: муфты, КИП, ПНР","Бикар","сварщики",date(2028,1,20),date(2028,5,15),D("89000000"),F_B),
 ("26","СЕЗОН 2: сдача","Бикар","ИТР",date(2028,5,15),date(2028,5,31),D("30000000"),F_B),
]
rr2=gant(ws2,"ВАРИАНТ 2: НЕ УСПЕВАЕМ — ХВОСТ ПЕРЕНОСИМ, ЗИМНИК ЗАНОВО",
         f"Сезон 1: {D_ST:%d.%m.%y} – 31.05.27 · простой 5 мес · Сезон 2: 01.11.27 – 31.05.28",W2,color_hdr="2E5395")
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
ws2.cell(row=rr2,column=2).fill=PatternFill("solid",fgColor="F8CBAD")
cc.fill=PatternFill("solid",fgColor="F8CBAD")

# ============ 3 АКТЫ — сумма ровно 1630
ws3=wb.create_sheet("3. Деньги по участкам")
ws3.sheet_view.showGridLines=False
ws3["A1"]="ДЕНЬГИ: ЗАКРЫВАЕМ ПО УЧАСТКАМ, НЕ ЖДЁМ ВСЁ"
ws3["A1"].font=TF; ws3.merge_cells("A1:G1")
ws3["A2"]="18 актов вместо 5. Сумма актов = 1 630 млн с НДС. Пик кассы −206 млн вместо −450."
ws3["A2"].font=SF; ws3.merge_cells("A2:G2")

ACTS=[
 ("Зимник уч. 1 (30 км)","КС-2 №1",80,"25.01.27","24.02.27"),
 ("Зимник уч. 2 (30 км)","КС-2 №2",80,"05.02.27","07.03.27"),
 ("Зимник уч. 3 (30 км)","КС-2 №3",80,"15.02.27","17.03.27"),
 ("Зимник уч. 4 (30 км)","КС-2 №4",80,"25.02.27","27.03.27"),
 ("ГНБ пер. 1–4","КС-2 №5",90,"10.03.27","09.04.27"),
 ("ГНБ пер. 5–8","КС-2 №6",90,"25.03.27","24.04.27"),
 ("ГНБ пер. 9–12","КС-2 №7",90,"10.04.27","10.05.27"),
 ("ГНБ пер. 13–16","КС-2 №8",90,"25.04.27","25.05.27"),
 ("Траншея 1 (ПК 0–3600)","КС-2 №9",120,"20.02.27","22.03.27"),
 ("Траншея 2 (ПК 3600–7200)","КС-2 №10",120,"10.03.27","09.04.27"),
 ("Траншея 3 (ПК 7200–10800)","КС-2 №11",120,"30.03.27","29.04.27"),
 ("Траншея 4 (ПК 10800–14330)","КС-2 №12",120,"20.04.27","20.05.27"),
 ("Кабель 1–4 (КЛС1–4)","КС-2 №13",70,"10.03.27","09.04.27"),
 ("Кабель 5–8 (КЛС5–8)","КС-2 №14",70,"25.03.27","24.04.27"),
 ("Кабель 9–11 (КЛС9–11)","КС-2 №15",65,"10.04.27","10.05.27"),
 ("Кабель 12–14 (КЛС12–14)","КС-2 №16",65,"25.04.27","25.05.27"),
 ("Муфты и КИП","КС-2 №17",85,"15.05.27","14.06.27"),
 ("ПНР и сдача","КС-2 №18",115,"28.05.27","27.06.27"),
]
r=4
r2=4
for i,h in enumerate(["Этап","Акт","Сумма, млн","Дата акта","Дата денег","Дней до денег"],1):
    c=ws3.cell(row=r2,column=i,value=h)
    c.font=HF; c.fill=PatternFill("solid",fgColor=N0); c.alignment=CEN; c.border=BOX
ws3.row_dimensions[r2].height=30
r=r2+1
sd=0
for nm,act,amt,da,dd in ACTS:
    ws3.cell(row=r,column=1,value=nm).font=NF; ws3.cell(row=r,column=1).alignment=LFT
    ws3.cell(row=r,column=2,value=act).font=NF; ws3.cell(row=r,column=2).alignment=CEN
    ca=ws3.cell(row=r,column=3,value=amt); ca.number_format="#,##0.0"
    ca.font=Font(bold=True); ca.alignment=RGT; sd+=amt
    ws3.cell(row=r,column=4,value=da).font=NF; ws3.cell(row=r,column=4).alignment=CEN
    ws3.cell(row=r,column=5,value=dd).font=NF; ws3.cell(row=r,column=5).alignment=CEN
    ws3.cell(row=r,column=6,value=30).font=NF; ws3.cell(row=r,column=6).alignment=CEN
    for ci in range(1,7): ws3.cell(row=r,column=ci).border=BOX
    r+=1
ws3.cell(row=r,column=1,value="ИТОГО").font=BF
ws3.cell(row=r,column=2,value=f"{len(ACTS)} актов").font=BF
c=ws3.cell(row=r,column=3,value=sd); c.number_format="#,##0.0"
c.font=Font(bold=True,size=12); c.alignment=RGT
for ci in range(1,7):
    ws3.cell(row=r,column=ci).border=BOX
    ws3.cell(row=r,column=ci).fill=PatternFill("solid",fgColor="F8CBAD")
r+=2

ws3.cell(row=r,column=1,value=f"СВЕРКА: {sd:,.0f} млн = цена контракта 1 630 млн").font=Font(bold=True,size=11,color=GN if abs(sd-1630)<1 else RD)
ws3.merge_cells(start_row=r,start_column=1,end_row=r,end_column=6); r+=2

ws3.cell(row=r,column=1,value="КАССА: ПИК И ПРОСВЕТ").font=BIG
r+=1
for i,h in enumerate(["Месяц","Приход","Расход","Остаток"],1):
    c=ws3.cell(row=r,column=i,value=h)
    c.font=HF; c.fill=PatternFill("solid",fgColor="2E5395"); c.alignment=CEN; c.border=BOX
r+=1
CASH=[("12.26",489.0,545.0),("01.27",0,150.0),("02.27",256.7,190.0),
      ("03.27",316.2,185.0),("04.27",298.0,175.0),("05.27",152.0,150.0),
      ("06.27",66.5,60.0),("07.27",23.4,20.0),("08.27",50.2,15.0),("09.27",0.0,0.0)]
bal=0.0; mn=0.0; mn_m=""
for m,inc,exp in CASH:
    bal+=inc-exp
    if bal<mn: mn=bal; mn_m=m
    f="FCE4EC" if bal<0 else None
    for j,v in enumerate([m,inc,exp,round(bal,1)],1):
        c=ws3.cell(row=r,column=j,value=v)
        c.border=BOX
        c.font=BF if j==4 else NF
        c.alignment=RGT if j>1 else CEN
        if j>1: c.number_format="#,##0.0"
        if f: c.fill=PatternFill("solid",fgColor=f)
    r+=1
for j,v in enumerate(["ПИК ДЕФИЦИТА",mn_m,round(mn,1),""],1):
    c=ws3.cell(row=r,column=j,value=v)
    c.font=Font(bold=True,size=12,color=RD); c.border=BOX
    c.fill=PatternFill("solid",fgColor="F8CBAD")
    c.alignment=RGT if j==3 else CEN
c=ws3.cell(row=r,column=3,value=round(mn,1)); c.number_format="#,##0.0"
r+=1
c=ws3.cell(row=r,column=1,value=f"Было бы при 5 общих актах: −450,6 млн → экономия ликвидности {450.6+mn:,.1f} млн")
c.font=Font(size=10,color=GN,bold=True)
ws3.merge_cells(start_row=r,start_column=1,end_row=r,end_column=6)

for c,w in [("A",34),("B",14),("C",14),("D",16),("E",14),("F",16)]:
    ws3.column_dimensions[c].width=w

# ============ 4 ИТОГ
ws4=wb.create_sheet("4. Итог маржи")
ws4.sheet_view.showGridLines=False
ws4["A1"]="СКОЛЬКО ОСТАЁТСЯ: ДВА СЦЕНАРИЯ"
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
POSTS=[("Субподряд зимник",ZIM,"фикс 320 с НДС"),
       ("Субподряд ГНБ",GNB,"фикс 320 с НДС, 16 переходов"),
       ("Асгард 10 % генподряд",ASG,"это и есть генподряд"),
       ("ФОТ 1 175 чел-мес",FOT,"ПОС: 193 739 чел-час ÷ 164,92"),
       ("Содержание техники, ГСМ",SOD,"калькуляция Игоря"),
       ("Закупка техники",TECH,"лизинг 35 % + наличные"),
       ("МТР: кабель + песок + муфты",MTR,"кабель внутри"),
       ("БГ на аванс и исполнение",BG,"платит Бикар"),
       ("Рекультивация",REK,""),
       ("Городок ВЗиС 184 места",GORODOK,"ПОС табл. 15.2")]
tot=D("0")
for nm,v,note in POSTS:
    tot+=v
    ws4.cell(row=r,column=1,value=nm).font=NF
    ws4.cell(row=r,column=1).alignment=LFT
    c=ws4.cell(row=r,column=2,value=float(v/M)); c.number_format="#,##0.0"
    c.font=NF; c.alignment=RGT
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
r+=2

ws4.cell(row=r,column=1,value="ЕСЛИ ВТОРОЙ СЕЗОН").font=BIG
r+=1
for i,h in enumerate(["Что добавляется","млн ₽","Почему"],1):
    c=ws4.cell(row=r,column=i,value=h)
    c.font=HF; c.fill=PatternFill("solid",fgColor="2E5395"); c.alignment=CEN; c.border=BOX
r+=1
for nm,v,note in [("Зимник заново 120 км",ZIM,"строили — строим снова"),
                  ("Лизинг 5 мес (ФОТ НЕ платим)",LEASE_M*5,"техника в лизинге"),
                  ("Зимовка и охрана техники",STORE_M*5,"консервация"),
                  ("Перебазировка",RELOC,"туда-обратно"),
                  ("Роспуск и заезд вахты",ROTAT,"билеты 131 × 2"),
                  ("Охрана объекта",GUARD,"ЧОП 5 мес")]:
    ws4.cell(row=r,column=1,value=nm).font=NF; ws4.cell(row=r,column=1).alignment=LFT
    c=ws4.cell(row=r,column=2,value=float(v/M)); c.number_format="#,##0.0"
    c.font=NF; c.alignment=RGT
    ws4.cell(row=r,column=3,value=note).font=Font(size=9)
    for ci in range(1,4): ws4.cell(row=r,column=ci).border=BOX
    r+=1
ws4.cell(row=r,column=1,value="ИТОГО ВТОРОЙ СЕЗОН").font=BF
c=ws4.cell(row=r,column=2,value=float((ZIM+IDLE)/M)); c.number_format="#,##0.0"
c.font=Font(bold=True,size=12,color=RD); c.alignment=RGT
for ci in range(1,4):
    ws4.cell(row=r,column=ci).border=BOX
    ws4.cell(row=r,column=ci).fill=PatternFill("solid",fgColor="F8CBAD")
r+=2

ws4.cell(row=r,column=1,value="ЧИСТЫЙ РЕЗУЛЬТАТ").font=BIG
r+=1
for i,h in enumerate(["Сценарий","Кабель 800 ₽/м","Кабель 536 ₽/м (смета)"],1):
    c=ws4.cell(row=r,column=i,value=h)
    c.font=HF; c.fill=PatternFill("solid",fgColor="1F6B3A"); c.alignment=CEN; c.border=BOX
r+=1
v1_no=PRICE-tot; v1_yes=PRICE+DIFF-tot
v2_no=PRICE-tot-ZIM-IDLE; v2_yes=PRICE+DIFF-tot-ZIM-IDLE
for nm,a,b,fill,clr in [("Один сезон",v1_no,v1_yes,"E2EFDA",GN),
                        ("Два сезона",v2_no,v2_yes,"FCE4EC",RD)]:
    ws4.cell(row=r,column=1,value=nm).font=Font(bold=True,size=11)
    for j,v in [(2,a),(3,b)]:
        c=ws4.cell(row=r,column=j,value=float(v/M))
        c.number_format="+#,##0.0;-#,##0.0"; c.font=Font(bold=True,size=12,color=clr)
        c.alignment=RGT
    for ci in range(1,4):
        ws4.cell(row=r,column=ci).border=BOX
        ws4.cell(row=r,column=ci).fill=PatternFill("solid",fgColor=fill)
    r+=1
r+=1

for t,c in [(f"Один сезон: {v1_no/M:+,.1f} … {v1_yes/M:+,.1f} млн. Газпром этого и хочет.",GN),
            (f"Два сезона: {v2_no/M:+,.1f} … {v2_yes/M:+,.1f} млн. Второй зимник убивает сделку.",RD),
            ("Второй сезон — только если зимник заплатят дважды.",N0),
            ("Разница за кабель 41,2 млн — в 9,5 раза меньше второго зимника (392 млн).",N0)]:
    ws4.cell(row=r,column=1,value="•  "+t).font=Font(size=11,color=c)
    ws4.merge_cells(start_row=r,start_column=1,end_row=r,end_column=3)
    ws4.cell(row=r,column=1).alignment=LFT
    r+=1

for c,w in [("A",36),("B",18),("C",42)]: ws4.column_dimensions[c].width=w

for s in wb.worksheets:
    s.page_setup.orientation="landscape"; s.page_setup.paperSize=8
    s.page_setup.fitToWidth=1; s.page_setup.fitToHeight=0
    s.sheet_properties.pageSetUpPr.fitToPage=True
    s.page_margins.left=0.2; s.page_margins.right=0.2
    s.page_margins.top=0.3; s.page_margins.bottom=0.3

wb.save(OUT)
print("="*80)
print("ГОТОВО")
print("="*80)
print(f"Листы: {wb.sheetnames}")
print(f"Акты: {sd} млн  (должно 1630)  {'OK' if abs(sd-1630)<1 else 'ОШИБКА'}")
print(f"Расход 1 сезон: {tot/M:,.1f} млн")
print(f"Второй сезон:   {(ZIM+IDLE)/M:,.1f} млн")
print(f"1 сезон: {v1_no/M:+,.1f} … {v1_yes/M:+,.1f}")
print(f"2 сезона: {v2_no/M:+,.1f} … {v2_yes/M:+,.1f}")
print(f"Пик кассы: {mn:,.1f} млн ({mn_m})")
