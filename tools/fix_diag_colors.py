"""Правка цветовых ключей в AudioDiagScreen на реальные из theme.js."""
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

p = Path("ting-tv-rn/src/AudioDiagScreen.js")
t = p.read_text(encoding="utf-8")

# В theme.js: bg0/bg1/bg2, live (вместо ok), t3, danger, gold — правим на них
t = t.replace("COLORS.bg || '#0A0C10'", "COLORS.bg0")
t = t.replace("COLORS.ok || '#4ECB71'", "COLORS.live")
t = t.replace("COLORS.t3 || '#8A8F98'", "COLORS.t3")

p.write_text(t, encoding="utf-8")
print("цвета приведены к theme.js")

for line in t.splitlines():
    if "COLORS." in line and ("bg0" in line or "live" in line or "t3" in line):
        print("  ", line.strip()[:100])
