"""Отклонение вектора от растровой границы: насколько «дрожит» обводка."""
from PIL import Image
import numpy as np
from scipy import ndimage

a = np.array(Image.open(
    r"C:\Users\Nikita-ASGARD\Desktop\user-group-1024-paint.png").convert("L")) < 128
b = np.array(Image.open(
    r"C:\Users\Nikita-ASGARD\Desktop\render_check.png").convert("L")) < 128

# Границы = пиксели области, у которых есть сосед вне области
def boundary(mask):
    er = ndimage.binary_erosion(mask, np.ones((3, 3)))
    return mask & ~er


ba, bb = boundary(a), boundary(b)

# Расстояние от каждого пикселя границы A до ближайшей точки границы B
dist_to_b = ndimage.distance_transform_edt(~bb)
d = dist_to_b[ba]

print(f"точек границы A: {len(d)}")
print(f"среднее отклонение : {d.mean():.2f} px  ({d.mean()/36:.3f} ед. сетки)")
print(f"медиана           : {np.median(d):.2f} px")
print(f"95-й перцентиль   : {np.percentile(d, 95):.2f} px")
print(f"максимум          : {d.max():.2f} px  ({d.max()/36:.3f} ед.)")

# Обратно: лишние выступы вектора
dist_to_a = ndimage.distance_transform_edt(~ba)
d2 = dist_to_a[bb]
print(f"вектор -> растровая граница, 95-й перцентиль: {np.percentile(d2, 95):.2f} px")
