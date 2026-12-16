"""Сравнение эмбеддингов и решение MATCH / AMBIGUOUS / NO_MATCH.

Правило ТЗ: топ-1 должен быть выше порога И отрываться от топ-2 на margin.
Иначе — AMBIGUOUS (предлагаем ручной режим), а не «почти угадали».
"""

from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np

MATCH = "MATCH"
AMBIGUOUS = "AMBIGUOUS"
NO_MATCH = "NO_MATCH"


@dataclass
class Candidate:
    employee_id: str
    score: float
    name: str | None = None
    embedding_id: int | None = None

    def as_dict(self) -> dict:
        return {
            "employee_id": self.employee_id,
            "score": round(float(self.score), 4),
            "name": self.name,
        }


@dataclass
class Decision:
    decision: str
    top1: float
    top2: float | None
    margin: float | None
    threshold: float
    required_margin: float
    candidates: list[Candidate] = field(default_factory=list)
    reason: str = ""

    def as_dict(self) -> dict:
        return {
            "decision": self.decision,
            "top1": round(float(self.top1), 4) if self.top1 is not None else None,
            "top2": round(float(self.top2), 4) if self.top2 is not None else None,
            "margin": round(float(self.margin), 4) if self.margin is not None else None,
            "threshold": round(float(self.threshold), 4),
            "required_margin": round(float(self.required_margin), 4),
            "candidates": [c.as_dict() for c in self.candidates],
            "reason": self.reason,
        }


def cosine(a: np.ndarray, b: np.ndarray) -> float:
    """Косинус для уже L2-нормированных векторов — простое скалярное произведение."""
    va = np.asarray(a, dtype=np.float32).reshape(-1)
    vb = np.asarray(b, dtype=np.float32).reshape(-1)
    if va.size != vb.size:
        raise ValueError(f"Размерности эмбеддингов не совпадают: {va.size} != {vb.size}")
    return float(np.dot(va, vb))


def best_per_employee(
    probe: np.ndarray, gallery: np.ndarray, employee_ids: list[str]
) -> list[Candidate]:
    """Скалярное произведение probe со всей галереей, максимум на сотрудника.

    gallery — (N, D) нормированные; employee_ids — длина N.
    50 человек на CPU — это микросекунды, поэтому ничего умнее не нужно.
    """
    if gallery.size == 0:
        return []
    probe = np.asarray(probe, dtype=np.float32).reshape(-1)
    sims = gallery @ probe

    best: dict[str, float] = {}
    for emp, s in zip(employee_ids, sims):
        val = float(s)
        if emp not in best or val > best[emp]:
            best[emp] = val

    out = [Candidate(employee_id=e, score=v) for e, v in best.items()]
    out.sort(key=lambda c: c.score, reverse=True)
    return out


def decide(
    candidates: list[Candidate],
    threshold: float,
    margin: float,
    *,
    top_k: int = 3,
    name_by_id: dict[str, str] | None = None,
) -> Decision:
    if not candidates:
        return Decision(
            decision=NO_MATCH,
            top1=0.0,
            top2=None,
            margin=None,
            threshold=threshold,
            required_margin=margin,
            candidates=[],
            reason="Нет эталонов для сравнения — база пуста.",
        )

    top = candidates[: max(top_k, 2)]
    if name_by_id:
        for c in top:
            c.name = name_by_id.get(c.employee_id)

    top1 = float(top[0].score)
    top2 = float(top[1].score) if len(top) > 1 else None
    gap = (top1 - top2) if top2 is not None else None

    if top1 < threshold:
        return Decision(
            decision=NO_MATCH,
            top1=top1,
            top2=top2,
            margin=gap,
            threshold=threshold,
            required_margin=margin,
            candidates=top,
            reason=f"Лучший score {top1:.3f} ниже порога {threshold:.3f}.",
        )

    if gap is None:
        return Decision(
            decision=MATCH,
            top1=top1,
            top2=None,
            margin=None,
            threshold=threshold,
            required_margin=margin,
            candidates=top,
            reason="В базе один эталон — сравнение 1:1.",
        )

    if gap < margin:
        return Decision(
            decision=AMBIGUOUS,
            top1=top1,
            top2=top2,
            margin=gap,
            threshold=threshold,
            required_margin=margin,
            candidates=top,
            reason=(
                f"Похожи двое: {top1:.3f} и {top2:.3f}, отрыв {gap:.3f} < {margin:.3f}. "
                "Нужен ручной выбор."
            ),
        )

    return Decision(
        decision=MATCH,
        top1=top1,
        top2=top2,
        margin=gap,
        threshold=threshold,
        required_margin=margin,
        candidates=top,
        reason=f"Уверенное совпадение {top1:.3f}, отрыв {gap:.3f}.",
    )


def verify(probe: np.ndarray, reference: np.ndarray, threshold: float) -> dict:
    score = cosine(probe, reference)
    return {
        "score": round(score, 4),
        "decision": MATCH if score >= threshold else NO_MATCH,
        "threshold": round(float(threshold), 4),
        "reason": (
            f"Совпадение {score:.3f} ≥ {threshold:.3f}."
            if score >= threshold
            else f"Не соответствуют: {score:.3f} < {threshold:.3f}."
        ),
    }
