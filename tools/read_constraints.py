"""constraintsForOptions и как deviceId доходит до getUserMedia."""
import sys

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

p = r"ting-tv-rn/node_modules/livekit-client/dist/livekit-client.esm.mjs"
t = open(p, encoding="utf-8", errors="replace").read()

for name in ["function constraintsForOptions", "function mergeDefaultOptions",
             "function normalizeOptions"]:
    i = t.find(name)
    print("=" * 20, name, "=" * 20)
    if i < 0:
        print("  не найден")
        continue
    print(t[i:i + 1100])
    print()
