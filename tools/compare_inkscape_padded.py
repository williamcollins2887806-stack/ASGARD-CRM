"""Сверка Inkscape с растром пользователя с учётом полей.

Пользовательский PNG: холст 1024, поля 80, иконка 864 (36 px на единицу).
Inkscape по умолчанию рендерит viewBox во весь холст. Приводим к одной
системе: экспорт в 864 и вставка в 1024 с отступом 80.
"""
from PIL import Image
import numpy as np

SIZE, PAD = 1024, 80
INNER = SIZE - 2 * PAD

ref = np.array(Image.open(
    r"C:\Users\Nikita-ASGARD\Desktop\user-group-1024-paint.png").convert("L")) < 128

ink = Image.open(r"C:\Users\Nikita-ASGARD\Desktop\ink_864.png").convert("L")
ink = ink.resize((INNER, INNER), Image.LANCZOS)

canvas = Image.new("L", (SIZE, SIZE), 255)
canvas.paste(ink, (PAD, PAD))
arr = np.array(canvas) < 128

inter = (ref & arr).sum()
union = (ref | arr).sum()
print(f"размер приведённого рендера: {arr.shape}")
print(f"IoU с учётом полей: {inter / union * 100:.2f}%")
print(f"площадь: растр {ref.sum()} / inkscape {arr.sum()}")
