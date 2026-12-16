"""Оценка качества работы системы по накопленным образцам (офлайн-обучение порога).

Модуль без ONNX и БД: на вход — матрицы векторов и метки, на выход — метрики.
Поэтому его можно проверить юнит-тестами и считать где угодно.

Термины:
  genuine   — образец сотрудника, который есть в базе (свой)
  impostor  — «чужой»: либо образец неизвестного человека, либо лучший чужой сотрудник
  FAR       — доля чужих, ошибочно принятых (ложное срабатывание)
  FRR       — доля своих, ошибочно отвергнутых (пропуск)
  EER       — точка, где FAR == FRR
"""

from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np


@dataclass
class SampleScore:
    sample_id: int
    employee_id: str | None      # None = «чужой» (не из базы)
    top1: float
    top2: float | None
    margin: float | None
    own: float | None            # score против правильного сотрудника (если он в базе)
    predicted: str | None        # на кого показала система
    photo_sha: str | None = None

    @property
    def genuine(self) -> bool:
        return self.employee_id is not None

    def impostor_score(self) -> float:
        """Худший для системы score: для чужих — top1, для своих — лучший чужой."""
        return self.top1 if self.employee_id is None else (self.top2 or 0.0)


@dataclass
class SweepRow:
    threshold: float
    far: float
    frr: float
    tar: float
    accuracy: float


@dataclass
class LearningReport:
    samples: int
    genuine: int
    impostor: int
    employees_in_gallery: int
    eer: float | None
    eer_threshold: float | None
    recommended_threshold: float | None
    recommended_margin: float | None
    current_threshold: float
    current_margin: float
    current: dict
    sweep: list[SweepRow] = field(default_factory=list)
    per_employee: list[dict] = field(default_factory=list)
    confusions: list[dict] = field(default_factory=list)
    failures: list[dict] = field(default_factory=list)
    notes: list[str] = field(default_factory=list)

    def as_dict(self) -> dict:
        return {
            "samples": self.samples,
            "genuine": self.genuine,
            "impostor": self.impostor,
            "employees_in_gallery": self.employees_in_gallery,
            "eer": self.eer,
            "eer_threshold": self.eer_threshold,
            "recommended_threshold": self.recommended_threshold,
            "recommended_margin": self.recommended_margin,
            "current_threshold": round(self.current_threshold, 4),
            "current_margin": round(self.current_margin, 4),
            "current": self.current,
            "basis": {
                "current": "top1 — как решает боевая 1:N (с отрывом)",
                "sweep": "own — score против правильного сотрудника (с текущим отрывом)",
                "eer": "own без отрыва — разделимость классов",
            },
            "sweep": [
                {"threshold": r.threshold, "far": r.far, "frr": r.frr, "tar": r.tar, "accuracy": r.accuracy}
                for r in self.sweep
            ],
            "per_employee": self.per_employee,
            "confusions": self.confusions,
            "failures": self.failures,
            "notes": self.notes,
        }


def score_samples(
    sample_vectors: np.ndarray,
    sample_employee_ids: list[str | None],
    sample_ids: list[int],
    gallery: np.ndarray,
    gallery_employee_ids: list[str],
    photo_shas: list[str | None] | None = None,
    gallery_photo_shas: dict[str, list[str]] | None = None,
    gallery_vectors: np.ndarray | None = None,
    lou_threshold: float = 0.995,
) -> list[SampleScore]:
    """Посчитать top1/top2/own по текущей галерее.

    gallery — (N, D) нормированные эталоны; сравнение только внутри одной модели
    (это ответственность вызывающего кода: он фильтрует по model_id).

    Если передан gallery_photo_shas, для каждого образца исключается его собственный
    кадр из галереи (leave-one-out). Иначе образец, который уже стал эталоном,
    сравнится сам с собой, получит score 1.0 и завысит метрики — это самый
    частый способ «нарисовать красивые цифры».
    """
    out: list[SampleScore] = []
    if sample_vectors.size == 0:
        return out

    lolo = gallery_photo_shas is not None or gallery_vectors is not None
    if not lolo:
        sims_matrix = sample_vectors @ gallery.T if gallery.size else np.zeros((len(sample_ids), 0))
        per_emp = _rank_per_employee(sims_matrix, gallery_employee_ids) if gallery.size else [
            [] for _ in range(len(sample_ids))
        ]
    else:
        per_emp = []
        for i in range(len(sample_ids)):
            sha = photo_shas[i] if photo_shas else None
            mask = np.ones(gallery.shape[0], dtype=bool)
            for j, emp in enumerate(gallery_employee_ids):
                if sha and sha in (gallery_photo_shas or {}).get(emp, ()):
                    mask[j] = False

            # sha обходится перекодированием кадра, поэтому дополнительно сверяем векторы:
            # почти единичный косинус = тот же кадр, его нельзя держать в галерее
            if gallery_vectors is not None and gallery_vectors.size and mask.any():
                near = (gallery_vectors[mask] @ sample_vectors[i]) >= lou_threshold
                if near.any():
                    idxs = np.where(mask)[0]
                    mask[idxs[near]] = False

            if not mask.any():
                per_emp.append([])
                continue
            sims = gallery[mask] @ sample_vectors[i]
            ids = [e for e, keep in zip(gallery_employee_ids, mask) if keep]
            per_emp.append(_rank_one(sims, ids))

    for idx, emp in enumerate(sample_employee_ids):
        ranked = per_emp[idx]
        top1 = ranked[0][1] if ranked else None
        top2 = ranked[1][1] if len(ranked) > 1 else None
        own = None
        if emp is not None:
            for e, s in ranked:
                if e == emp:
                    own = s
                    break
            if own is None:
                own = 0.0  # у сотрудника нет эталонов в текущей модели
        out.append(
            SampleScore(
                sample_id=sample_ids[idx],
                employee_id=emp,
                top1=round(float(top1), 4) if top1 is not None else 0.0,
                top2=round(float(top2), 4) if top2 is not None else None,
                margin=round(float(top1 - top2), 4) if (top1 is not None and top2 is not None) else None,
                own=round(float(own), 4) if own is not None else None,
                predicted=ranked[0][0] if ranked else None,
                photo_sha=photo_shas[idx] if photo_shas else None,
            )
        )
    return out


def _rank_one(sims: np.ndarray, employee_ids: list[str]) -> list[tuple[str, float]]:
    best: dict[str, float] = {}
    for emp, sim in zip(employee_ids, sims):
        val = float(sim)
        if emp not in best or val > best[emp]:
            best[emp] = val
    return sorted(best.items(), key=lambda kv: kv[1], reverse=True)


def _rank_per_employee(sims_matrix: np.ndarray, employee_ids: list[str]) -> list[list[tuple[str, float]]]:
    return [_rank_one(row, employee_ids) for row in sims_matrix]


def _evaluate_at(scores: list[SampleScore], threshold: float, margin: float | None = None,
                 *, similarity: str = "own") -> dict:
    """Метрики при заданном пороге (и опционально отрыве).

    similarity:
      "own"   — сравнение «образец против правильного сотрудника». Это корректная
                метрика качества распознавания: она не зависит от того, кого ещё
                знает база, и годится для подбора порога.
      "top1"  — как решает боевая 1:N (лучший кандидат). Тогда «свой принят»
                означает ещё и «назван правильный человек».

    ВАЖНО: раньше tp считался по own, но решение принималось по predicted, из-за чего
    образец, уверенно приписанный ЧУЖОМУ, засчитывался как верно принятый — метрика
    показывала TAR=1.0 при 100% путаницы.
    """
    genuine = [s for s in scores if s.genuine]
    impostor = [s for s in scores if not s.genuine]

    def accepted(score: float, gap: float | None) -> bool:
        if score < threshold:
            return False
        if margin is not None and gap is not None and gap < margin:
            return False
        return True

    def genuine_correct(s: SampleScore) -> bool:
        if similarity == "top1":
            correct = s.predicted is not None and s.predicted == s.employee_id
            return correct and accepted(s.top1, s.margin)
        return accepted(s.own or 0.0, s.margin)

    tp = sum(1 for s in genuine if genuine_correct(s))
    fn = len(genuine) - tp
    fp = sum(1 for s in impostor if accepted(s.top1, s.margin))
    tn = len(impostor) - fp

    confused = [
        s for s in genuine
        if s.predicted is not None and s.employee_id is not None and s.predicted != s.employee_id
        and accepted(s.top1, s.margin)
    ]

    far = fp / len(impostor) if impostor else 0.0
    frr = fn / len(genuine) if genuine else 0.0

    return {
        "threshold": round(threshold, 4),
        "margin": round(margin, 4) if margin is not None else None,
        "genuine_total": len(genuine),
        "impostor_total": len(impostor),
        "true_accept": tp,
        "false_reject": fn,
        "false_accept": fp,
        "true_reject": tn,
        "confused": len(confused),
        "far": round(far, 4),
        "frr": round(frr, 4),
        "tar": round(tp / len(genuine), 4) if genuine else 0.0,
        "accuracy": round((tp + tn) / max(1, len(genuine) + len(impostor)), 4),
    }


def sweep(scores: list[SampleScore], lo: float = 0.20, hi: float = 0.90, step: float = 0.02,
          margin: float | None = None) -> list[SweepRow]:
    """Кривая FAR/FRR по порогу.

    margin передаётся, чтобы кривая описывала ту же систему, что и боевое решение:
    без учёта отрыва получалось расхождение (в бою AMBIGUOUS, на графике «принят»).
    """
    rows: list[SweepRow] = []
    t = lo
    while t <= hi + 1e-9:
        m = _evaluate_at(scores, round(t, 2), margin)
        rows.append(
            SweepRow(
                threshold=round(t, 2),
                far=m["far"],
                frr=m["frr"],
                tar=m["tar"],
                accuracy=m["accuracy"],
            )
        )
        t = round(t + step, 4)
    return rows


def build_report(
    scores: list[SampleScore],
    *,
    current_threshold: float,
    current_margin: float,
    employees_in_gallery: int,
) -> LearningReport:
    genuine = [s for s in scores if s.genuine]
    impostor = [s for s in scores if not s.genuine]
    notes: list[str] = []

    if not scores:
        notes.append("Образцов нет. Снимите несколько кадров в лаборатории: своих и «чужого».")

    if not genuine:
        notes.append("Нет образцов своих сотрудников — FRR посчитать нельзя.")
    if not impostor:
        notes.append("Нет «чужих» образцов — FAR посчитать нельзя. Снимите человека, которого нет в базе.")

    rows = sweep(scores, margin=current_margin) if scores else []

    eer = None
    eer_threshold = None
    # EER считается по «чистому» порогу без отрыва: это характеристика разделимости
    # классов, а не конкретной политики. Иначе на малой выборке EER искусственно растёт.
    rows_no_margin = sweep(scores) if scores else []
    if genuine and impostor and rows_no_margin:
        best = min(rows_no_margin, key=lambda r: abs(r.far - r.frr))
        eer = round((best.far + best.frr) / 2, 4)
        eer_threshold = best.threshold

    recommended_threshold = None
    recommended_margin = None
    if genuine and impostor and rows:
        # политика: не пропускать чужих (FAR <= 0.01), затем максимум TAR.
        # Кривая уже учитывает текущий отрыв — рекомендация не может быть лучше,
        # чем реальное поведение системы.
        safe = [r for r in rows if r.far <= 0.01]
        pick = max(safe, key=lambda r: r.tar) if safe else min(rows, key=lambda r: (r.far, -r.tar))
        recommended_threshold = pick.threshold
        if not safe:
            notes.append(
                "Ни при одном пороге FAR ≤ 1% — классов не разделить. Нужны более качественные кадры "
                "или больше эталонов на человека."
            )

        # На малой выборке метрики врут: один «чужой» образец даёт FAR=0 при любом пороге,
        # и «оптимальным» оказывается самый низкий. Такую рекомендацию нельзя выдавать
        # как готовую — ограничиваем разумным окном и честно пишем, что данных мало.
        thin = len(impostor) < 3 or len(genuine) < 3
        floor, ceil = 0.30, 0.70
        clamped = min(ceil, max(floor, recommended_threshold))
        if clamped != recommended_threshold:
            notes.append(
                f"Порог {recommended_threshold:.2f} вне рабочего окна {floor:.2f}…{ceil:.2f} — "
                f"ограничен до {clamped:.2f}."
            )
            recommended_threshold = clamped
        if thin:
            notes.append(
                f"Мало образцов (своих {len(genuine)}, чужих {len(impostor)}). "
                "Рекомендация ориентировочная: для уверенного порога нужно ≥ 3 своих и ≥ 3 чужих, "
                "лучше по 5–10 на человека."
            )

        # Отрыв: насколько топ-1 должен быть выше топ-2.
        # Брать перцентиль margin своих образцов нельзя: при маленькой галерее отрыв
        # всегда огромный (второй кандидат случайный), и рекомендация выходит за пределы
        # разумного. Считаем от реального зазора между классами и ограничиваем 0.02..0.12.
        g_min_own = min((s.own or 0.0) for s in genuine)
        i_max_top = max(s.top1 for s in impostor)
        gap = g_min_own - i_max_top
        if gap > 0:
            recommended_margin = round(min(0.12, max(0.02, gap * 0.2)), 3)
        else:
            recommended_margin = 0.05
            notes.append(
                f"Зазор между классами отрицательный ({gap:+.3f}): свой минимум {g_min_own:.3f} "
                f"ниже чужого максимума {i_max_top:.3f}. Отрыв оставлен консервативным (0.05)."
            )

    # «плохая работа» по людям
    per_employee: list[dict] = []
    by_emp: dict[str, list[SampleScore]] = {}
    for s in genuine:
        by_emp.setdefault(s.employee_id or "?", []).append(s)
    for emp, items in sorted(by_emp.items(), key=lambda kv: -len(kv[1])):
        misses = [s for s in items if (s.own or 0.0) < current_threshold]
        wrong = [s for s in items if s.predicted and s.predicted != emp and s.top1 >= current_threshold]
        per_employee.append(
            {
                "employee_id": emp,
                "samples": len(items),
                "own_p50": round(float(np.median([s.own or 0.0 for s in items])), 4),
                "own_min": round(float(min(s.own or 0.0 for s in items)), 4),
                "misses": len(misses),
                "miss_rate": round(len(misses) / len(items), 4),
                "confusions": len(wrong),
            }
        )

    confusions = [
        {
            "sample_id": s.sample_id,
            "employee_id": s.employee_id,
            "predicted": s.predicted,
            "score": s.top1,
            "own": s.own,
        }
        for s in genuine
        if s.predicted and s.employee_id and s.predicted != s.employee_id and s.top1 >= current_threshold
    ]

    # проблемные кадры: свои, но ниже порога — по ним видно, что мешает
    failures = [
        {
            "sample_id": s.sample_id,
            "employee_id": s.employee_id,
            "own": s.own,
            "top1": s.top1,
            "margin": s.margin,
            "photo_sha": s.photo_sha,
        }
        for s in genuine
        if (s.own or 0.0) < current_threshold
    ]
    failures.sort(key=lambda f: f["own"] or 0.0)

    return LearningReport(
        samples=len(scores),
        genuine=len(genuine),
        impostor=len(impostor),
        employees_in_gallery=employees_in_gallery,
        eer=eer,
        eer_threshold=eer_threshold,
        recommended_threshold=recommended_threshold,
        recommended_margin=recommended_margin,
        current_threshold=current_threshold,
        current_margin=current_margin,
        # current описывает БОЕВОЕ поведение 1:N: «свой принят» = назван правильный
        # человек. Иначе 100% путаницы выглядело бы как TAR=1.0.
        current=_evaluate_at(scores, current_threshold, current_margin, similarity="top1") if scores else {},
        sweep=rows,
        per_employee=per_employee,
        confusions=confusions,
        failures=failures[:50],
        notes=notes,
    )
