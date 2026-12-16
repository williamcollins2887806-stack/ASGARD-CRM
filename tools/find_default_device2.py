"""Откуда LiveKit берёт deviceId 'default'."""
import re
import sys

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

p = r"ting-tv-rn/node_modules/livekit-client/dist/livekit-client.esm.mjs"
t = open(p, encoding="utf-8", errors="replace").read()

for pat in [r"deviceId:\s*'default'", r'"default"']:
    hits = [m.start() for m in re.finditer(pat, t)]
    print(f"{pat}: {len(hits)}")
    for h in hits[:6]:
        s = max(0, h - 200)
        print("   ...", t[s:h + 160].replace("\n", " ")[-340:])
    print()
