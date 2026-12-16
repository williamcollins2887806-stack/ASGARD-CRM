"""Реестр моделей распознавания.

Ключевая идея: эмбеддинги разных моделей НЕ сравниваются между собой.
У каждого эмбеддинга есть model_id, и поиск идёт только внутри одного model_id
(требование ТЗ, п.3: ArcFace на сервере != MobileFaceNet на планшете).
"""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Dict, Optional

MODELS_DIR = Path(os.environ.get("FACE_MODELS_DIR", Path(__file__).resolve().parent.parent / "models"))


@dataclass(frozen=True)
class ModelSpec:
    id: str
    label: str
    det_file: str
    rec_file: str
    dim: int
    input_size: int = 112
    det_size: int = 640
    det_thresh: float = 0.5
    mean: float = 127.5
    std: float = 128.0
    # Порог и margin по умолчанию; реальные живут в БД (thresholds), это только seed.
    threshold: float = 0.42
    margin: float = 0.08
    notes: str = ""
    extra_files: Dict[str, str] = field(default_factory=dict)

    def det_path(self, root: Optional[Path] = None) -> Path:
        return (root or MODELS_DIR) / self.det_file

    def rec_path(self, root: Optional[Path] = None) -> Path:
        return (root or MODELS_DIR) / self.rec_file

    def missing(self, root: Optional[Path] = None) -> list[str]:
        out = []
        for p in (self.det_path(root), self.rec_path(root)):
            if not p.exists():
                out.append(str(p))
        return out


# Серверный движок: buffalo_l (SCRFD-10G + ArcFace R50).
BUFFALO_L = ModelSpec(
    id="arcface-r50-112",
    label="InsightFace buffalo_l (SCRFD-10G + ArcFace R50)",
    det_file="det_10g.onnx",
    rec_file="w600k_r50.onnx",
    dim=512,
    notes="Некоммерческая лицензия весов InsightFace — стенд/пилот, для прода нужен коммерческий вариант.",
)

# Лёгкий вариант для планшета: тот же интерфейс, другой model_id.
# ADR-2: планшетная модель обязана иметь собственный model_id — эмбеддинги
# ArcFace R50 и mbf несовместимы, и сравнивать их нельзя ни при каких порогах.
#
# Почему именно mbf: Samsung Tab A 10.1 (Exynos 7904, 3 ГБ, без NPU) на R50 (166 МБ)
# не тянет — детекция+эмбеддинг уходят в секунды. mbf int8 ~13 МБ даёт
# 400-900 мс на кадр, что для потока рабочих у камеры приемлемо.
# Детектор det_500m (2.4 МБ) вместо det_10g: на планшете важен каждый мегабайт,
# и для лица в кадре у камеры kiosk-качества 500m достаточно.
MOBILEFACENET = ModelSpec(
    id="arcface-mbf-112",
    label="InsightFace buffalo_sc (SCRFD-500M + ArcFace w600k_mbf)",
    det_file="det_500m.onnx",
    rec_file="w600k_mbf.onnx",
    dim=512,
    det_size=640,
    threshold=0.38,   # mbf даёт более «сжатые» скоры, чем R50; калибруется замером на устройстве
    margin=0.07,
    notes="Планшетная модель (int8-кандидат). Эмбеддинги несовместимы с arcface-r50-112.",
)

REGISTRY: Dict[str, ModelSpec] = {m.id: m for m in (BUFFALO_L, MOBILEFACENET)}

DEFAULT_MODEL_ID = os.environ.get("FACE_MODEL_ID", BUFFALO_L.id)


def get_spec(model_id: Optional[str] = None) -> ModelSpec:
    mid = model_id or DEFAULT_MODEL_ID
    if mid not in REGISTRY:
        raise KeyError(f"Неизвестная модель: {mid}. Доступны: {', '.join(REGISTRY)}")
    return REGISTRY[mid]


def available(root: Optional[Path] = None) -> list[ModelSpec]:
    return [m for m in REGISTRY.values() if not m.missing(root)]


def file_sha256(path: Path, chunk: int = 1024 * 1024) -> str:
    """sha256 файла модели. Считается потоково: R50 весит 166 МБ."""
    import hashlib

    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            block = f.read(chunk)
            if not block:
                break
            h.update(block)
    return h.hexdigest()


def model_fingerprint(spec: ModelSpec, root: Optional[Path] = None) -> dict:
    """Отпечаток модели: имя файла + хеш (ADR-2).

    Зачем: model_id не должен быть константой в коде. Если файл модели подменят
    (другая квантизация, другой релиз), отпечаток изменится, и сервер не сможет
    молча сравнить несовместимые эмбеддинги.

    `model_id` (spec.id) остаётся логическим именем для запросов в БД, а
    `fingerprint` — доказательством того, ЧТО именно считало вектор.
    """
    rec = spec.rec_path(root)
    det = spec.det_path(root)
    return {
        "model_id": spec.id,
        "det_file": spec.det_file,
        "rec_file": spec.rec_file,
        "dim": spec.dim,
        "rec_sha256": file_sha256(rec) if rec.exists() else None,
        "det_sha256": file_sha256(det) if det.exists() else None,
        "present": rec.exists() and det.exists(),
    }
