"""Сигнатура setCameraEnabled в livekit-client 2.23."""
import re
import sys

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

p = r"ting-tv-rn/node_modules/livekit-client/dist/livekit-client.esm.mjs"
t = open(p, encoding="utf-8", errors="replace").read()

for m in re.finditer(r"async setCameraEnabled\(", t):
    print("=== setCameraEnabled ===")
    print(t[m.start():m.start() + 700])
    print()

# И как называется тип опций
for name in ["VideoCaptureOptions", "CameraCaptureOptions"]:
    i = t.find(name)
    print(f"{name}: {'есть' if i > 0 else 'нет'}")
