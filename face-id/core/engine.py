"""Единая точка входа ядра: detect → embed → search / verify.

Этот модуль — то, что встраивается в планшет как «ядро».
Никаких зависимостей от FastAPI/БД: только numpy/opencv/onnxruntime.
Поэтому его можно импортировать и в серверном API, и в офлайн-движке планшета.
"""

from __future__ import annotations

import time
from dataclasses import dataclass, field
from typing import Iterable

import numpy as np

from .align import align
from .arcface import ArcFace
from .landmarks import landmarks_payload
from .landmarks106 import Landmark106, GROUPS as GROUPS_106, landmarks_payload_106
from .matching import Candidate, Decision, best_per_employee, decide, verify
from .models import ModelSpec, get_spec
from .quality import QualityParams, QualityResult, evaluate
from .scrfd import DetectedFace, SCRFD


@dataclass
class FaceResult:
    """Результат обработки одного кадра."""

    face: DetectedFace | None
    embedding: np.ndarray | None
    quality: QualityResult
    timings: dict[str, float] = field(default_factory=dict)
    faces_count: int = 0
    crop: np.ndarray | None = None
    landmarks: dict | None = None
    landmarks_count: int = 0

    def as_dict(self) -> dict:
        return {
            "model_id": None,
            "detected": self.face is not None,
            "faces_count": self.faces_count,
            "face": self.face.as_dict() if self.face else None,
            "landmarks": self.landmarks,
            "landmarks_count": self.landmarks_count,
            "quality": self.quality.as_dict(),
            "timings": {k: round(v, 1) for k, v in self.timings.items()},
        }


class FaceEngine:
    """Движок 1:N и 1:1 для одной модели.

    Экземпляр тяжёлый (ONNX-сессии), поэтому создаётся один раз на процесс.
    Потокобезопасность: onnxruntime-сессия потокобезопасна на run();
    а вот состояние не храним, поэтому вызовы из нескольких потоков допустимы.
    """

    def __init__(self, spec: ModelSpec | None = None, det_size: int | None = None,
                 threads: int | None = None, max_side: int = 1024,
                 quality: QualityParams | None = None, landmarks: bool = True):
        self.spec = spec or get_spec()
        self.detector = SCRFD(self.spec, det_size=det_size, threads=threads)
        self.recognizer = ArcFace(self.spec, threads=threads)
        self.max_side = max_side
        self.quality_params = quality or QualityParams()
        # 106 точек нужны для маски на экране; для идентификации достаточно 5
        self._lm106: Landmark106 | None = None
        self._lm106_enabled = landmarks

    def _landmarks106(self) -> Landmark106 | None:
        """Ленивая загрузка модели 106 точек: ~5 МБ, ~10 мс на кадр."""
        if not self._lm106_enabled:
            return None
        if self._lm106 is None:
            try:
                self._lm106 = Landmark106()
            except FileNotFoundError:
                self._lm106_enabled = False
                return None
        return self._lm106

    def with_quality(self, params: QualityParams) -> "FaceEngine":
        """Копия движка с другими гейтами (сессии ONNX переиспользуются)."""
        clone = FaceEngine.__new__(FaceEngine)
        clone.spec = self.spec
        clone.detector = self.detector
        clone.recognizer = self.recognizer
        clone.max_side = self.max_side
        clone.quality_params = params
        # переносим и модель точек: иначе копия без этих полей падает в analyze()
        clone._lm106 = self._lm106
        clone._lm106_enabled = self._lm106_enabled
        return clone

    @property
    def model_id(self) -> str:
        return self.spec.id

    @property
    def dim(self) -> int:
        return self.spec.dim

    def analyze(self, img_bgr: np.ndarray, *, with_crop: bool = False) -> FaceResult:
        """Полный проход: детекция, качество, выравнивание, эмбеддинг."""
        t0 = time.perf_counter()
        faces = self.detector.detect(img_bgr, max_side=self.max_side)
        t_det = (time.perf_counter() - t0) * 1000.0

        quality = evaluate(img_bgr, faces, self.quality_params)
        if not faces:
            return FaceResult(
                face=None,
                embedding=None,
                quality=quality,
                timings={"detect_ms": t_det, "embed_ms": 0.0, "total_ms": t_det},
                faces_count=0,
            )

        face = max(faces, key=lambda f: f.area)
        t1 = time.perf_counter()
        crop = align(img_bgr, face.kps, self.spec.input_size)
        vec = self.recognizer.embed(crop)
        t_emb = (time.perf_counter() - t1) * 1000.0

        # маска: 106 точек, если модель доступна (иначе остаются 5 + овал)
        t2 = time.perf_counter()
        lm106 = self._landmarks106()
        dense = None
        if lm106 is not None:
            pts = lm106.detect(img_bgr, face)
            if pts is not None:
                others = [(f, lm106.detect(img_bgr, f)) for f in faces if f is not face]
                dense = landmarks_payload_106(img_bgr, pts, extra_faces=others)
        t_lm = (time.perf_counter() - t2) * 1000.0

        return FaceResult(
            face=face,
            embedding=vec,
            quality=quality,
            timings={
                "detect_ms": t_det,
                "embed_ms": t_emb,
                "landmarks_ms": t_lm,
                "total_ms": t_det + t_emb + t_lm,
            },
            faces_count=len(faces),
            crop=crop if with_crop else None,
            landmarks=dense or landmarks_payload(img_bgr, face),
            landmarks_count=106 if dense else 5,
        )

    def analyze_landmarks(
        self, img_bgr: np.ndarray, max_side: int | None = None
    ) -> dict:
        """Быстрый путь для живой подсказки: детекция + 106 точек, без эмбеддинга.

        Эмбеддинг не нужен, пока человек только позиционируется, а он самый
        дорогой (~120 мс). Итого ~40-60 мс на кадр — можно гонять часто.
        """
        faces = self.detector.detect(img_bgr, max_side=max_side or 640)
        if not faces:
            return {
                "detected": False,
                "faces_count": 0,
                "landmarks": None,
                "landmarks_count": 0,
                "quality": QualityResult(True, {"face_found": False},
                                         ["Лицо не найдено. Подойдите ближе."]).as_dict(),
            }

        face = max(faces, key=lambda f: f.area)
        quality = evaluate(img_bgr, faces, self.quality_params)

        lm106 = self._landmarks106()
        dense = None
        if lm106 is not None:
            pts = lm106.detect(img_bgr, face)
            if pts is not None:
                others = [(f, lm106.detect(img_bgr, f)) for f in faces if f is not face]
                dense = landmarks_payload_106(img_bgr, pts, extra_faces=others)

        return {
            "detected": True,
            "faces_count": len(faces),
            "landmarks": dense or landmarks_payload(img_bgr, face, extra_faces=faces),
            "landmarks_count": 106 if dense else 5,
            "quality": quality.as_dict(),
        }

    def identify(
        self,
        img_bgr: np.ndarray,
        gallery: np.ndarray,
        employee_ids: list[str],
        threshold: float,
        margin: float,
        *,
        name_by_id: dict[str, str] | None = None,
    ) -> dict:
        """1:N. Возвращает ответ API целиком (decision + качество + тайминги)."""
        t0 = time.perf_counter()
        res = self.analyze(img_bgr)
        if res.embedding is None:
            out = res.as_dict()
            out.update(
                {
                    "model_id": self.model_id,
                    "decision": "NO_FACE",
                    "reason": (res.quality.reasons or ["Лицо не найдено."])[0],
                    "candidates": [],
                }
            )
            out["timings"] = {k: round(v, 1) for k, v in res.timings.items()}
            return out

        t1 = time.perf_counter()
        candidates: list[Candidate] = best_per_employee(res.embedding, gallery, employee_ids)
        decision = decide(candidates, threshold, margin, name_by_id=name_by_id)
        t_search = (time.perf_counter() - t1) * 1000.0

        out = res.as_dict()
        out.update(decision.as_dict())
        out["model_id"] = self.model_id
        out["timings"]["search_ms"] = round(t_search, 1)
        out["timings"]["total_ms"] = round((time.perf_counter() - t0) * 1000.0, 1)
        return out

    def verify_against(
        self,
        img_bgr: np.ndarray,
        references: Iterable[np.ndarray],
        threshold: float,
    ) -> dict:
        """1:1. references — эталоны выбранного сотрудника (может быть несколько)."""
        refs = [np.asarray(r, dtype=np.float32) for r in references]
        if not refs:
            return {"decision": "ERROR", "reason": "У сотрудника нет эталонов.", "score": None}

        t0 = time.perf_counter()
        res = self.analyze(img_bgr)
        if res.embedding is None:
            out = res.as_dict()
            out.update(
                {
                    "model_id": self.model_id,
                    "decision": "NO_FACE",
                    "score": None,
                    "reason": (res.quality.reasons or ["Лицо не найдено."])[0],
                }
            )
            return out

        scores = [verify(res.embedding, r, threshold) for r in refs]
        best = max(scores, key=lambda s: s["score"])
        t_ver = (time.perf_counter() - t0) * 1000.0

        out = res.as_dict()
        out.update(best)
        out["model_id"] = self.model_id
        out["scores"] = [s["score"] for s in scores]
        out["timings"]["verify_ms"] = round(t_ver, 1)
        out["timings"]["total_ms"] = round(t_ver, 1)
        return out


_ENGINE: FaceEngine | None = None


def get_engine() -> FaceEngine:
    """Ленивый синглтон на процесс."""
    global _ENGINE
    if _ENGINE is None:
        _ENGINE = FaceEngine()
    return _ENGINE


def reset_engine() -> None:
    global _ENGINE
    _ENGINE = None
