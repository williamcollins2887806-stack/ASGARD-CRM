# -*- coding: utf-8 -*-
"""Убирает 'режим совместимости' в docx: правит word/settings.xml."""
import os, sys, zipfile, shutil, re
sys.stdout.reconfigure(encoding="utf-8")

OUTDIR = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС"

COMPAT = """<w:compat>
<w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/>
</w:compat>"""

def fix(path):
    tmp = path + ".tmp"
    with zipfile.ZipFile(path, "r") as zin:
        items = zin.infolist()
        data = {i.filename: zin.read(i.filename) for i in items}
    if "word/settings.xml" not in data:
        return False, "нет settings.xml"
    s = data["word/settings.xml"].decode("utf-8")
    before = s
    # заменить существующий compatSetting
    s = re.sub(r'<w:compatSetting w:name="compatibilityMode"[^/]*/>',
               '<w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/>', s)
    if 'compatibilityMode' not in s:
        # вставить блок compat перед </w:settings>
        if "<w:compat>" in s:
            s = s.replace("<w:compat>", "<w:compat>", 1)
        else:
            s = s.replace("</w:settings>", COMPAT + "</w:settings>")
    # также убрать w:compat с старыми настройками, если мешает
    data["word/settings.xml"] = s.encode("utf-8")
    with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED) as zout:
        for i in items:
            zout.writestr(i, data[i.filename])
    shutil.move(tmp, path)
    return s != before, "ok"

for f in sorted(os.listdir(OUTDIR)):
    if not f.endswith(".docx"):
        continue
    p = os.path.join(OUTDIR, f)
    try:
        changed, msg = fix(p)
        print(f"{f:<48} {'исправлено' if changed else msg}")
    except Exception as e:
        print(f"{f:<48} ОШИБКА: {e}")
