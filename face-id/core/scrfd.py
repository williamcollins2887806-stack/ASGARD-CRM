"""SCRFD-детектор лиц (ONNX, CPU).

Реализация декодирования анкоров и NMS без зависимости от insightface-пакета:
на проде нужен только onnxruntime + numpy + opencv-headless.
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from .align import estimate_pose
from .models import ModelSpec


@dataclass
class DetectedFace:
    bbox: tuple[float, float, float, float]  # x1, y1, x2, y2 в координатах исходного изображения
    score: float
    kps: np.ndarray  # (5,2) в координатах исходного изображения

    @property
    def width(self) -> float:
        return self.bbox[2] - self.bbox[0]

    @property
    def height(self) -> float:
        return self.bbox[3] - self.bbox[1]

    @property
    def area(self) -> float:
        return max(self.width, 0.0) * max(self.height, 0.0)

    def as_dict(self) -> dict:
        yaw, roll = estimate_pose(self.kps)
        return {
            "bbox": [round(float(v), 1) for v in self.bbox],
            "score": round(float(self.score), 4),
            "kps": [[round(float(x), 1), round(float(y), 1)] for x, y in self.kps],
            "yaw": round(yaw, 1),
            "roll": round(roll, 1),
        }


def _distance2bbox(points: np.ndarray, distance: np.ndarray) -> np.ndarray:
    x1 = points[:, 0] - distance[:, 0]
    y1 = points[:, 1] - distance[:, 1]
    x2 = points[:, 0] + distance[:, 2]
    y2 = points[:, 1] + distance[:, 3]
    return np.stack([x1, y1, x2, y2], axis=-1)


def _distance2kps(points: np.ndarray, distance: np.ndarray) -> np.ndarray:
    out = []
    for i in range(0, distance.shape[1], 2):
        px = points[:, 0] + distance[:, i]
        py = points[:, 1] + distance[:, i + 1]
        out.append(np.stack([px, py], axis=-1))
    return np.stack(out, axis=0)  # (5, N, 2)


class SCRFD:
    def __init__(self, spec: ModelSpec, det_size: int | None = None, threads: int | None = None):
        import onnxruntime as ort

        path = spec.det_path()
        if not path.exists():
            raise FileNotFoundError(f"Нет модели детектора: {path}. Запусти tools/fetch_models.py")

        so = ort.SessionOptions()
        so.intra_op_num_threads = int(threads or os.environ.get("FACE_ORT_THREADS", 2))
        so.inter_op_num_threads = 1
        so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL

        self.session = ort.InferenceSession(str(path), sess_options=so, providers=["CPUExecutionProvider"])
        self.input_name = self.session.get_inputs()[0].name
        self.output_names = [o.name for o in self.session.get_outputs()]
        self.spec = spec

        self.input_mean = spec.mean
        self.input_std = spec.std
        self.input_size = (det_size or spec.det_size, det_size or spec.det_size)
        self.det_thresh = spec.det_thresh
        self.nms_thresh = 0.4

        n_out = len(self.output_names)
        if n_out == 6:
            self.fmc = 2
            self._strides = [8, 16, 32]
            self._num_anchors = 2
            self.use_kps = False
        elif n_out == 9:
            self.fmc = 3
            self._strides = [8, 16, 32]
            self._num_anchors = 2
            self.use_kps = True
        elif n_out == 15:
            self.fmc = 5
            self._strides = [8, 16, 32, 64, 128]
            self._num_anchors = 1
            self.use_kps = True
        else:
            raise RuntimeError(f"Неожиданное число выходов SCRFD: {n_out}")

    def detect(self, img_bgr: np.ndarray, max_side: int | None = None) -> list[DetectedFace]:
        """Детекция. img_bgr — BGR numpy. max_side ограничивает вход (CPU-бюджет)."""
        import cv2

        h0, w0 = img_bgr.shape[:2]
        if h0 == 0 or w0 == 0:
            return []

        work = img_bgr
        if max_side and max(h0, w0) > max_side:
            scale = float(max_side) / float(max(h0, w0))
            work = cv2.resize(img_bgr, (int(round(w0 * scale)), int(round(h0 * scale))), interpolation=cv2.INTER_AREA)
        h, w = work.shape[:2]

        im_ratio = float(h) / float(w)
        model_ratio = float(self.input_size[1]) / float(self.input_size[0])
        if im_ratio > model_ratio:
            new_h = self.input_size[1]
            new_w = int(round(new_h / im_ratio))
        else:
            new_w = self.input_size[0]
            new_h = int(round(new_w * im_ratio))
        det_scale = float(new_h) / float(h)

        resized = cv2.resize(work, (new_w, new_h))
        det_img = np.zeros((self.input_size[1], self.input_size[0], 3), dtype=np.uint8)
        det_img[:new_h, :new_w, :] = resized

        blob = cv2.dnn.blobFromImage(
            det_img,
            1.0 / self.input_std,
            self.input_size,
            (self.input_mean, self.input_mean, self.input_mean),
            swapRB=True,
        )
        outs = self.session.run(self.output_names, {self.input_name: blob})

        scores_list: list[np.ndarray] = []
        bboxes_list: list[np.ndarray] = []
        kpss_list: list[np.ndarray] = []

        for idx, stride in enumerate(self._strides):
            scores = outs[idx]
            bbox_preds = outs[idx + self.fmc] * stride
            if self.use_kps:
                kps_preds = outs[idx + self.fmc * 2] * stride

            height = self.input_size[1] // stride
            width = self.input_size[0] // stride
            anchor_centers = np.stack(np.mgrid[:height, :width][::-1], axis=-1).astype(np.float32)
            anchor_centers = (anchor_centers * stride).reshape((-1, 2))
            if self._num_anchors > 1:
                anchor_centers = np.stack([anchor_centers] * self._num_anchors, axis=1).reshape((-1, 2))

            pos = np.where(scores >= self.det_thresh)[0]
            if pos.size == 0:
                continue
            bboxes = _distance2bbox(anchor_centers, bbox_preds)
            scores_list.append(scores[pos])
            bboxes_list.append(bboxes[pos])
            if self.use_kps:
                kpss = _distance2kps(anchor_centers, kps_preds)
                kpss = kpss.reshape((kpss.shape[0], -1, 2))
                kpss_list.append(kpss[:, pos, :].transpose(1, 0, 2))

        if not scores_list:
            return []

        scores = np.vstack(scores_list).ravel()
        bboxes = np.vstack(bboxes_list) / det_scale
        order = scores.argsort()[::-1]
        scores = scores[order]
        bboxes = bboxes[order]
        kpss = None
        if kpss_list:
            kpss = np.vstack(kpss_list)[order] / det_scale

        keep = self._nms(bboxes, scores)
        out: list[DetectedFace] = []
        # координаты считались в рабочем (возможно уменьшенном) масштабе — вернуть в исходный
        back = float(w0) / float(w) if w else 1.0
        for i in keep:
            b = bboxes[i] * back
            k = kpss[i] * back if kpss is not None else np.zeros((5, 2), dtype=np.float32)
            out.append(
                DetectedFace(
                    bbox=(float(b[0]), float(b[1]), float(b[2]), float(b[3])),
                    score=float(scores[i]),
                    kps=np.asarray(k, dtype=np.float32),
                )
            )
        return out

    def _nms(self, boxes: np.ndarray, scores: np.ndarray) -> list[int]:
        x1, y1, x2, y2 = boxes[:, 0], boxes[:, 1], boxes[:, 2], boxes[:, 3]
        areas = np.maximum(x2 - x1, 0) * np.maximum(y2 - y1, 0)
        order = scores.argsort()[::-1]
        keep: list[int] = []
        while order.size > 0:
            i = int(order[0])
            keep.append(i)
            if order.size == 1:
                break
            rest = order[1:]
            xx1 = np.maximum(x1[i], x1[rest])
            yy1 = np.maximum(y1[i], y1[rest])
            xx2 = np.minimum(x2[i], x2[rest])
            yy2 = np.minimum(y2[i], y2[rest])
            inter = np.maximum(0.0, xx2 - xx1) * np.maximum(0.0, yy2 - yy1)
            union = areas[i] + areas[rest] - inter
            iou = np.where(union > 0, inter / np.maximum(union, 1e-9), 0.0)
            order = rest[iou <= self.nms_thresh]
        return keep


def load_image(path: str | Path) -> np.ndarray:
    import cv2

    data = np.fromfile(str(path), dtype=np.uint8)
    img = cv2.imdecode(data, cv2.IMREAD_COLOR)
    if img is None:
        raise ValueError(f"Не удалось прочитать изображение: {path}")
    return img
