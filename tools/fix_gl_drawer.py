"""Патч 11: заменить пустой GlDrawer на GlRectDrawer (исправление вылета).

D-469. КОРЕНЬ «вылетает из приложения при подключении к конференции».

В патче TextureView (D-461) я передал в init() АНОНИМНЫЙ GlDrawer с пустыми
методами drawOes/drawRgb/drawYuv. EglRenderer вызывает эти методы на каждый
кадр — и при первом же кадре нативный слой падает, потому что рисовать нечем.

JS-лог не успевает ничего отправить: процесс умирает нативно. Поэтому в
journald нет ни [fatal], ни [error] — только «сессия логов начата» после
каждого перезапуска.

Правильно: использовать GlRectDrawer — стандартный рисовальщик из WebRTC SDK,
которым пользуется сам SurfaceViewRenderer.

Скрипт идемпотентен.
"""
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

SRC = Path("ting-tv-rn/node_modules/@livekit/react-native-webrtc/android/src/main/java"
           "/com/oney/WebRTCModule/WebRTCView.java")

if not SRC.exists():
    print(f"ПРОВАЛ: нет {SRC}")
    sys.exit(1)

text = SRC.read_text(encoding="utf-8")

if "GlRectDrawer" in text:
    print("уже исправлено (GlRectDrawer есть)")
    sys.exit(0)

# Найти блок анонимного drawer целиком
start = text.find("new RendererCommon.GlDrawer() {")
if start < 0:
    print("ПРОВАЛ: не нашёл анонимный GlDrawer")
    sys.exit(1)

# Блок заканчивается на "});"  после release()
end_marker = "                });"
end = text.find(end_marker, start)
if end < 0:
    print("ПРОВАЛ: не нашёл конец блока drawer")
    sys.exit(1)
end += len(end_marker)

OLD_BLOCK = text[start:end]

NEW_BLOCK = """/* D-469: GlRectDrawer — штатный рисовальщик WebRTC (его использует сам
                   SurfaceViewRenderer). Пустой анонимный drawer НЕЛЬЗЯ: EglRenderer
                   вызывает drawOes/drawRgb/drawYuv на каждый кадр, и при первом
                   кадре приложение падало нативно — без единой строки в JS-логе. */
                   new livekit.org.webrtc.GlRectDrawer());"""

text = text[:start] + NEW_BLOCK + text[end:]
SRC.write_text(text, encoding="utf-8")

print(f"исправлено: {SRC}")
print()
for line in text.splitlines():
    if "GlRectDrawer" in line or "textureViewRenderer.init" in line:
        print("  ", line.strip()[:110])
