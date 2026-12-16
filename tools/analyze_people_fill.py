"""Анализ связности заполненной иконки: силуэты не должны слипнуться."""
from PIL import Image
import numpy as np
from scipy import ndimage

src = r"C:\Users\Nikita-ASGARD\Desktop\user-group-1024-paint.png"
arr = np.array(Image.open(src).convert("L")) < 128

lbl, n = ndimage.label(arr)
sizes = ndimage.sum(arr, lbl, range(1, n + 1))
order = np.argsort(sizes)[::-1]

print(f"всего связных областей: {n}")
for i in order[:6]:
    if sizes[i] < 200:
        break
    ys, xs = np.where(lbl == i + 1)
    print(f"  область {i+1}: {int(sizes[i])} px, x {xs.min()}-{xs.max()}, y {ys.min()}-{ys.max()}")

# Проверка: есть ли дырки (головы-кольца остались полыми?)
filled = ndimage.binary_fill_holes(arr)
holes = filled & ~arr
hl, hn = ndimage.label(holes)
if hn:
    hs = ndimage.sum(holes, hl, range(1, hn + 1))
    big = [(i + 1, int(hs[i])) for i in np.argsort(hs)[::-1][:5] if hs[i] > 100]
    print(f"полых мест (дырок) крупнее 100 px: {len(big)} -> {big}")
else:
    print("полых мест нет — все силуэты залиты")
