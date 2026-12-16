"""
Сравнение всех доступных вариантов иконок одной картинкой.

Зачем: залить ВСЁ набором Телемоста невозможно — у части иконок solid-версии
нет вообще (user-group, more, settings, broadcast, close, fullscreen-off), а у
micro-on наоборот есть ТОЛЬКО solid. Один стиль из их ассетов не собрать.
Поэтому показываем варианты рядом и даём выбрать.

Генерирует public/_icon_compare.html и снимает скриншоты через Playwright.
Запуск: python tools/compare_icon_variants.py && node tools/shot_icon_compare.mjs
"""
import json
import re
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

SRC = Path(r"C:\Users\Nikita-ASGARD\Desktop\telemost-reference\icons"
           r"\icons-orbita.c00e42e0d677421f911ce95631b44c11.svg")
ROOT = Path(__file__).resolve().parent.parent
OUT_JSON = ROOT / "public" / "assets" / "js" / "_icon_variants.json"
OUT_HTML = ROOT / "public" / "_icon_compare.html"

src = SRC.read_text(encoding="utf-8", errors="replace")


def symbol(sid):
    m = re.search(r'<symbol id="' + re.escape(sid) + r'"[^>]*>(.*?)</symbol>', src, re.S)
    if not m:
        return None
    body = m.group(1)
    g = re.search(r"<g([^>]*)>", body)
    g_fill = ""
    if g:
        mf = re.search(r'fill="([^"]+)"', g.group(1))
        if mf:
            g_fill = mf.group(1)
    paths = []
    for p in re.findall(r"<path[^>]*?/>", body):
        d = re.search(r'd="([^"]+)"', p)
        if not d:
            continue
        rule = "evenodd" if 'fill-rule="evenodd"' in p else "nonzero"
        paths.append({"d": d.group(1), "fillRule": rule})
    if not paths:
        return None
    return {"paths": paths, "gFill": g_fill or "currentColor"}


# (подпись, ключ, [кандидаты: (метка, symbol id)])
ITEMS = [
    ("Микрофон", "mic", [("solid (сейчас)", "micro-on-solid-md")]),
    ("Мик выкл", "mic_off", [("solid (сейчас)", "micro-off-solid-md"),
                            ("outline", "micro-off-outline-sm")]),
    ("Камера", "cam", [("solid (сейчас)", "camera-solid-md"),
                       ("outline", "camera-outline-md")]),
    ("Камера выкл", "cam_off", [("solid (сейчас)", "camera-off-solid-md"),
                                ("outline", "camera-off-outline-md")]),
    ("Выйти", "hang", [("solid (сейчас)", "call-end-solid-md"),
                       ("outline", "call-end-outline-md")]),
    ("Чат", "chat", [("outline (сейчас)", "chat-group-outline-md"),
                     ("solid", "chat-group-solid-md")]),
    ("Люди", "people", [("outline (сейчас)", "user-group-outline-md")]),
    ("Ещё", "more", [("outline (сейчас)", "more-horizontal-outline-md")]),
    ("Настройки", "settings", [("outline (сейчас)", "settings-outline-md")]),
    ("Экран", "broadcast", [("outline (сейчас)", "broadcast-outline-md")]),
    ("Закрыть", "close", [("solid (сейчас)", "close-circle-solid-sm")]),
    ("В CRM", "fullscreen_off", [("outline (сейчас)", "fullscreen-off-outline-md")]),
    ("Завершить", "stop", [("solid (сейчас)", "stop-solid-md")]),
]

data = {}
for label, key, cands in ITEMS:
    data[key] = {"label": label, "variants": []}
    for vlabel, sid in cands:
        s = symbol(sid)
        if s:
            data[key]["variants"].append({"name": vlabel, "sid": sid, "paths": s["paths"], "fill": s["gFill"]})

OUT_JSON.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")

# HTML для скриншота: две колонки — «как сейчас» и «максимально залито»
html = """<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8">
<title>Варианты иконок</title>
<style>
  body{margin:0;background:#1a1a1d;color:#F4F6F8;font:600 13px/1.4 Manrope,system-ui,sans-serif}
  .wrap{padding:26px 30px}
  h2{font-size:15px;margin:0 0 4px;letter-spacing:.2px}
  .sub{color:rgba(244,246,248,.55);font-size:12px;font-weight:500;margin-bottom:18px}
  .row{display:flex;gap:14px;flex-wrap:wrap;margin-bottom:22px}
  .cell{width:92px;text-align:center}
  .circle{width:64px;height:64px;border-radius:50%;background:rgba(255,255,255,.10);
    display:grid;place-items:center;margin:0 auto 9px;color:#F4F6F8}
  .circle.solidbg{background:rgba(255,255,255,.16)}
  .cap{font-size:11px;color:rgba(244,246,248,.72);font-weight:600}
  .note{font-size:11px;color:rgba(244,246,248,.45);margin-top:3px;font-weight:500}
  .hdr{font-size:12px;color:#C8A84E;font-weight:800;letter-spacing:.6px;text-transform:uppercase;margin:0 0 10px}
  .band{border-top:1px solid rgba(255,255,255,.08);padding-top:20px;margin-top:6px}
</style></head><body><div class="wrap">
"""
html += '<h2>Иконки Тинга — варианты оформления</h2>'
html += '<div class="sub">Слева — как сейчас в проде. Ниже — что даёт набор Телемоста.</div>'

html += '<div class="hdr">Как сейчас</div><div class="row" id="current"></div>'
html += '<div class="band"><div class="hdr">Все доступные варианты по каждой иконке</div><div id="all"></div></div>'
html += "</div><script>const DATA = " + json.dumps(data, ensure_ascii=False) + """;

function svg(paths, fill){
  return '<svg viewBox="0 0 24 24" width="28" height="28">' +
    paths.map(p => '<path fill="'+fill+'" fill-rule="'+p.fillRule+'" d="'+p.d+'"/>').join('') + '</svg>';
}
const cur = document.getElementById('current');
Object.entries(DATA).forEach(([k,v])=>{
  const use = v.variants[0];
  cur.insertAdjacentHTML('beforeend',
    '<div class="cell"><div class="circle">'+svg(use.paths, use.fill)+'</div>'+
    '<div class="cap">'+v.label+'</div></div>');
});
const all = document.getElementById('all');
Object.entries(DATA).forEach(([k,v])=>{
  let row = '<div style="margin-bottom:16px"><div style="font-size:11px;color:rgba(244,246,248,.5);'+
    'margin-bottom:7px;font-weight:700">'+v.label+'</div><div class="row" style="margin-bottom:0">';
  v.variants.forEach(va=>{
    row += '<div class="cell" style="width:112px"><div class="circle">'+svg(va.paths, va.fill)+'</div>'+
      '<div class="cap">'+va.name+'</div></div>';
  });
  row += '</div></div>';
  all.insertAdjacentHTML('beforeend', row);
});
</script></body></html>"""
OUT_HTML.write_text(html, encoding="utf-8")

print(f"записано: {OUT_HTML}")
print(f"вариантов по иконкам: {sum(len(v['variants']) for v in data.values())}")
for k, v in data.items():
    print(f"  {v['label']:12} {len(v['variants'])}: " + ", ".join(x['name'] for x in v['variants']))
