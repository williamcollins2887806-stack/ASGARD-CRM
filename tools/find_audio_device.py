"""Как react-native-webrtc выбирает микрофон: deviceId для audioinput."""
import glob
import os
import sys

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

root = r"ting-tv-rn/node_modules/@livekit/react-native-webrtc/android"
for dirpath, _, filenames in os.walk(root):
    for fn in filenames:
        if not fn.endswith(".java"):
            continue
        p = os.path.join(dirpath, fn)
        try:
            t = open(p, encoding="utf-8", errors="replace").read()
        except Exception:
            continue
        if "audio-1" in t or ("AudioRecord" in t and "deviceId" in t):
            print("===", fn, "===")
            for i, line in enumerate(t.split("\n"), 1):
                s = line.strip()
                if ("audio-1" in s or "AudioRecord" in s or "deviceId" in s
                        or "getAudioSource" in s or "audioSource" in s):
                    print(f"  {i}: {s[:150]}")
            print()
