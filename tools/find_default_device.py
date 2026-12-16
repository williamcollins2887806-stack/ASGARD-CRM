"""Где в react-native-webrtc JS deviceId превращается в "default"."""
import glob
import os
import sys

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

root = r"ting-tv-rn/node_modules/@livekit/react-native-webrtc/src"
files = glob.glob(root + "/**/*.ts", recursive=True)
print("файлов:", len(files))

for f in files:
    t = open(f, encoding="utf-8", errors="replace").read()
    if '"default"' in t or "'default'" in t:
        print("\n===", os.path.basename(f), "===")
        for i, line in enumerate(t.split("\n"), 1):
            if "default" in line and ("deviceId" in line or "facingMode" in line
                                      or "video" in line):
                print(f"  {i}: {line.strip()[:160]}")
