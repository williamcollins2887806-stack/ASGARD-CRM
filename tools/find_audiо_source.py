"""Есть ли в livekit-client возможность выбрать аудиовход на Android."""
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
        t = open(p, encoding="utf-8", errors="replace").read()
        if "AudioRecord" in t or "setAudioSource" in t or "audioSource" in t.lower():
            hits = [l.strip() for l in t.split("\n")
                    if "AudioRecord" in l or "setAudioSource" in l or "VOICE_" in l
                    or "MIC" in l or "MediaRecorder.AudioSource" in l]
            if hits:
                print("===", fn, "===")
                for h in hits[:12]:
                    print("  ", h[:140])
                print()
