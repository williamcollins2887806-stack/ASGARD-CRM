"""Полный контекст нормализации video-опций в livekit-client."""
import sys

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

p = r"ting-tv-rn/node_modules/livekit-client/dist/livekit-client.esm.mjs"
t = open(p, encoding="utf-8", errors="replace").read()

marker = "internalOptions.video === true"
i = t.find(marker)
print(t[max(0, i - 800):i + 900])
