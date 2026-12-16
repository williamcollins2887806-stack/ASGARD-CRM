"""Сверка рендера Inkscape с исходным PNG пользователя (с приведением размера)."""
from PIL import Image
import numpy as np

ref = np.array(Image.open(
    r"C:\Users\Nikita-ASGARD\Desktop\user-group-1024-paint.png").convert("L")) < 128
ink_img = Image.open(r"C:\Users\Nikita-ASGARD\Desktop\ink_test.png").convert("L")
ink_img = ink_img.resize((1024, 1024), Image.LANCZOS)
ink = np.array(ink_img) < 128

inter = (ref & ink).sum()
union = (ref | ink).sum()
print(f"IoU после масштабирования: {inter / union * 100:.2f}%")
print(f"площадь растр {ref.sum()} / inkscape {ink.sum()}")
