# -*- coding: utf-8 -*-
import sys, re
sys.stdout.reconfigure(encoding="utf-8")
F = r"C:\Users\Nikita-ASGARD\Downloads\_zak\Извещение. ЭТП ГПБ.doc"
raw = open(F, "rb").read()
# это HTML/XML в однобайтовой кодировке
for enc in ("cp1251","utf-8","koi8-r"):
    try:
        s = raw.decode(enc)
        if "<html" in s.lower() or "<?xml" in s.lower():
            print(f"=== {enc} — HTML, {len(s)} символов ===")
            break
    except Exception:
        pass
else:
    s = raw.decode("cp1251","ignore")

# вытаскиваем текст из HTML
t = re.sub(r"<style.*?</style>", " ", s, flags=re.S|re.I)
t = re.sub(r"<script.*?</script>", " ", t, flags=re.S|re.I)
t = re.sub(r"<[^>]+>", "\n", t)
t = t.replace("&nbsp;"," ").replace("&quot;",'"').replace("&amp;","&").replace("&lt;","<").replace("&gt;",">")
lines=[re.sub(r"[ \t]+"," ",l).strip() for l in t.split("\n")]
lines=[l for l in lines if len(l)>2]

print(f"Строк: {len(lines)}\n")
for l in lines:
    print(l[:240])
