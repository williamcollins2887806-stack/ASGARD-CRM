"""Как livekit-client мержит facingMode в videoCaptureDefaults."""
import re
import sys

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

p = r"ting-tv-rn/node_modules/livekit-client/dist/livekit-client.esm.mjs"
t = open(p, encoding="utf-8", errors="replace").read()

print("facingMode вхождений:", len(re.findall(r"facingMode", t)))
print()

for m in re.finditer(r"facingMode", t):
    s = max(0, m.start() - 320)
    snippet = t[s:m.start() + 220].replace("\n", " ")
    print("...", snippet[-500:])
    print()

# Дефолты
i = t.find("videoCaptureDefaults")
print("=== videoCaptureDefaults ===")
for m in list(re.finditer(r"videoCaptureDefaults", t))[:3]:
    s = max(0, m.start() - 150)
    print("...", t[s:m.start() + 400].replace("\n", " ")[:520])
    print()
