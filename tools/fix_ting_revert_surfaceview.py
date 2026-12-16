# -*- coding: utf-8 -*-
"""
D-479: откат рендера с TextureView на SurfaceView.

Почему откат. Переход на TextureView (D-461) нужен был ради плашек с именами
ПОВЕРХ видео. Но вместе с ним пришёл крах при входе в зал, который не убрали
ни GlRectDrawer (D-469), ни отложенная поверхность (D-474). Логи обрывались
сразу после «аудиосессия запущена», то есть падение шло в нативном коде
рендера — мимо JS.

SurfaceView — штатный, годами проверенный путь WebRTC SDK. Он же был до всех
этих правок, и вылетов тогда не было. Возвращаем его; имена участников
рисуем отдельной строкой под кадром, а не поверх.

Идемпотентно.
"""
import io
import sys

PATH = (
    r"C:\Users\Nikita-ASGARD\ASGARD-CRM\ting-tv-rn"
    r"\node_modules\@livekit\react-native-webrtc\android\src\main\java"
    r"\com\oney\WebRTCModule\WebRTCView.java"
)

with io.open(PATH, encoding="utf-8") as fh:
    src = fh.read()

old = "        textureView = true;\n"
if old not in src:
    if "textureView = false;" in src:
        print("УЖЕ ОТКАЧЕНО (textureView = false)")
        sys.exit(0)
    print("НЕ НАЙДЕНО: textureView = true")
    sys.exit(1)

new = (
    "        /* D-479: ОТКАТ на SurfaceView. TextureView давал крах в нативном\n"
    "           рендере при входе в зал; ни GlRectDrawer (D-469), ни отложенная\n"
    "           поверхность (D-474) его не убрали. SurfaceView — штатный путь\n"
    "           WebRTC, проверенный до всех правок. Имена участников рисуем\n"
    "           отдельной строкой под кадром (Tile.js). */\n"
    "        textureView = false;\n"
)
src = src.replace(old, new, 1)

with io.open(PATH, "w", encoding="utf-8") as fh:
    fh.write(src)

with io.open(PATH, encoding="utf-8") as fh:
    check = fh.read()
assert "textureView = false;" in check
assert "textureView = true;" not in check
assert "\ufffd" not in check, "битая кодировка"
print("OK: рендер возвращён на SurfaceView")
