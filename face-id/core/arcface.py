"""ArcFace-эмбеддинги (ONNX, CPU)."""

from __future__ import annotations

import os

import numpy as np

from .models import ModelSpec


class ArcFace:
    def __init__(self, spec: ModelSpec, threads: int | None = None):
        import onnxruntime as ort

        path = spec.rec_path()
        if not path.exists():
            raise FileNotFoundError(f"Нет модели распознавания: {path}. Запусти tools/fetch_models.py")

        so = ort.SessionOptions()
        so.intra_op_num_threads = int(threads or os.environ.get("FACE_ORT_THREADS", 2))
        so.inter_op_num_threads = 1
        so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL

        self.session = ort.InferenceSession(str(path), sess_options=so, providers=["CPUExecutionProvider"])
        self.input_name = self.session.get_inputs()[0].name
        self.output_name = self.session.get_outputs()[0].name
        self.spec = spec

    def embed(self, aligned_bgr: np.ndarray) -> np.ndarray:
        """aligned_bgr — уже выровненный кроп 112×112 (BGR uint8)."""
        size = self.spec.input_size
        if aligned_bgr.shape[0] != size or aligned_bgr.shape[1] != size:
            raise ValueError(f"Ожидался кроп {size}×{size}, получен {aligned_bgr.shape}")

        img = aligned_bgr[:, :, ::-1].astype(np.float32)  # BGR -> RGB
        img = (img - self.spec.mean) / self.spec.std
        blob = np.transpose(img, (2, 0, 1))[np.newaxis, ...].astype(np.float32)

        out = self.session.run([self.output_name], {self.input_name: blob})[0]
        vec = np.asarray(out, dtype=np.float32).reshape(-1)
        norm = float(np.linalg.norm(vec))
        if norm <= 1e-8:
            raise ValueError("Модель вернула нулевой эмбеддинг")
        return vec / norm

    def embed_many(self, crops: list[np.ndarray]) -> np.ndarray:
        if not crops:
            return np.zeros((0, self.spec.dim), dtype=np.float32)
        return np.stack([self.embed(c) for c in crops], axis=0)


def to_bytes(vec: np.ndarray) -> bytes:
    return np.asarray(vec, dtype=np.float32).tobytes()


def from_bytes(blob: bytes, dim: int) -> np.ndarray:
    vec = np.frombuffer(blob, dtype=np.float32)
    if vec.size != dim:
        raise ValueError(f"Размер эмбеддинга {vec.size} != {dim}")
    n = float(np.linalg.norm(vec))
    return vec / n if n > 0 else vec
