"""Проверка PNG: прозрачность и размеры."""
from PIL import Image
import numpy as np

for s in (24, 96, 512):
    p = rf"C:\Users\Nikita-ASGARD\ASGARD-CRM\public\assets\icons\people-filled-{s}.png"
    im = Image.open(p)
    a = np.array(im)
    if im.mode == "RGBA":
        alpha = a[..., 3]
        opaque = int((alpha > 10).sum())
        print(f"{s}px: {im.mode} {im.size}  непрозрачных {opaque}  "
              f"альфа min={alpha.min()} max={alpha.max()}")
    else:
        print(f"{s}px: {im.mode} {im.size}  АЛЬФЫ НЕТ")
