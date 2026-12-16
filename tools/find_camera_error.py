"""Откуда в react-native-webrtc берётся "could not find camera with deviceId: default or facingMode: user"."""
import glob
import os
import sys

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

root = r"ting-tv-rn/node_modules/@livekit/react-native-webrtc/android"
PATTERNS = ["could not find camera", "facingMode", "GetUserMedia", "constraints"]

found = 0
for dirpath, dirnames, filenames in os.walk(root):
    for fn in filenames:
        if not fn.endswith((".java", ".kt")):
            continue
        p = os.path.join(dirpath, fn)
        try:
            t = open(p, encoding="utf-8", errors="replace").read()
        except Exception:
            continue
        if "could not find camera" in t:
            found += 1
            print("===", os.path.basename(p), "===")
            for i, line in enumerate(t.split("\n"), 1):
                if "could not find camera" in line or "facingMode" in line or "deviceId" in line:
                    print(f"  {i}: {line.strip()[:150]}")
            print()

print("файлов с сообщением:", found)
