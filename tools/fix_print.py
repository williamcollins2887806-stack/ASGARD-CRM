import sys
sys.stdout.reconfigure(encoding="utf-8")
p = r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tools\xlsx_final.py"
s = open(p, encoding="utf-8").read()

old = 'wb.save(OUT)'
new = '''# ---- настройки печати: альбомная, по ширине страницы
for wss in (ws, ws2):
    wss.page_setup.orientation = "landscape"
    wss.page_setup.paperSize = 8      # A3
    wss.page_setup.fitToWidth = 1
    wss.page_setup.fitToHeight = 0
    wss.sheet_properties.pageSetUpPr.fitToPage = True
    wss.print_options.horizontalCentered = True
    wss.page_margins.left = 0.3
    wss.page_margins.right = 0.3
    wss.page_margins.top = 0.4
    wss.page_margins.bottom = 0.4

ws.print_title_rows = f"{HDR}:{HDR}"
wb.save(OUT)'''
assert old in s, "save"
s = s.replace(old, new, 1)
open(p, "w", encoding="utf-8").write(s)
print("ok")
