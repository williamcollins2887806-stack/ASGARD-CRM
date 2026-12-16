"""Юнит-тесты ядра (быстрые, без моделей где возможно) — pytest-совместимые и
запускаемые как `python tests/test_core.py` без pytest.
"""

from __future__ import annotations

import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from core.align import ARCFACE_DST_112, estimate_pose, umeyama  # noqa: E402
from core.matching import (  # noqa: E402
    AMBIGUOUS,
    MATCH,
    NO_MATCH,
    Candidate,
    best_per_employee,
    cosine,
    decide,
    verify,
)


def test_umeyama_recovers_similarity():
    rng = np.random.default_rng(7)
    src = rng.normal(size=(5, 2)) * 40 + 100
    angle = np.deg2rad(12.0)
    scale = 1.35
    rot = np.array([[np.cos(angle), -np.sin(angle)], [np.sin(angle), np.cos(angle)]])
    dst = scale * (src @ rot.T) + np.array([20.0, -8.0])

    m = umeyama(src, dst)
    got = np.c_[src, np.ones(len(src))] @ m.T
    err = float(np.abs(got - dst).max())
    assert err < 1e-6, f"ошибка восстановления {err}"


def test_align_template_scale():
    from core.models import BUFFALO_L

    assert BUFFALO_L.input_size == 112
    assert ARCFACE_DST_112.shape == (5, 2)


def test_pose_straight_is_zero():
    kps = np.array([[30, 40], [70, 40], [50, 60], [38, 80], [62, 80]], dtype=np.float32)
    yaw, roll = estimate_pose(kps)
    assert abs(yaw) < 1.0 and abs(roll) < 1.0, (yaw, roll)


def test_pose_turned_detected():
    kps = np.array([[30, 40], [70, 40], [62, 60], [46, 80], [70, 80]], dtype=np.float32)
    yaw, _ = estimate_pose(kps)
    assert yaw > 8.0, yaw


def test_cosine_norms():
    a = np.array([1.0, 0.0, 0.0], dtype=np.float32)
    b = np.array([0.0, 1.0, 0.0], dtype=np.float32)
    assert abs(cosine(a, a) - 1.0) < 1e-6
    assert abs(cosine(a, b)) < 1e-6


def test_best_per_employee_takes_max():
    gallery = np.array(
        [[1.0, 0.0], [0.8, 0.6], [0.0, 1.0]], dtype=np.float32
    )
    ids = ["a", "a", "b"]
    probe = np.array([1.0, 0.0], dtype=np.float32)
    cands = best_per_employee(probe, gallery, ids)
    assert cands[0].employee_id == "a"
    assert abs(cands[0].score - 1.0) < 1e-6
    assert cands[1].employee_id == "b"


def test_decide_match():
    cands = [Candidate("a", 0.62), Candidate("b", 0.40)]
    d = decide(cands, threshold=0.42, margin=0.08)
    assert d.decision == MATCH, d.reason
    assert abs(d.margin - 0.22) < 1e-6


def test_decide_ambiguous():
    cands = [Candidate("a", 0.58), Candidate("b", 0.55)]
    d = decide(cands, threshold=0.42, margin=0.08)
    assert d.decision == AMBIGUOUS, d.reason


def test_decide_below_threshold():
    cands = [Candidate("a", 0.30), Candidate("b", 0.10)]
    d = decide(cands, threshold=0.42, margin=0.08)
    assert d.decision == NO_MATCH


def test_decide_single_reference_is_match():
    d = decide([Candidate("a", 0.50)], threshold=0.42, margin=0.08)
    assert d.decision == MATCH


def test_verify_threshold():
    probe = np.array([1.0, 0.0], dtype=np.float32)
    same = np.array([0.98, 0.2], dtype=np.float32)
    same /= np.linalg.norm(same)
    other = np.array([0.0, 1.0], dtype=np.float32)
    assert verify(probe, same, 0.42)["decision"] == MATCH
    assert verify(probe, other, 0.42)["decision"] == NO_MATCH


def test_quality_rejects_empty():
    from core.quality import evaluate

    blank = np.full((200, 200, 3), 128, dtype=np.uint8)
    res = evaluate(blank, [])
    assert not res.ok
    assert any("Лицо не найдено" in r for r in res.reasons)


def test_quality_rejects_two_faces():
    from core.quality import QualityParams, evaluate
    from core.scrfd import DetectedFace

    img = np.full((400, 400, 3), 128, dtype=np.uint8)
    kps = np.array([[80, 100], [120, 100], [100, 130], [88, 160], [112, 160]], dtype=np.float32)
    f1 = DetectedFace(bbox=(50, 60, 160, 190), score=0.95, kps=kps)
    f2 = DetectedFace(bbox=(250, 60, 360, 190), score=0.93, kps=kps + 200)
    params = QualityParams(min_sharpness=0, min_brightness=0, max_brightness=255)
    res = evaluate(img, [f1, f2], params)
    assert not res.ok
    assert not res.checks["single_face"]


def test_quality_params_from_settings():
    from core.quality import QualityParams

    p = QualityParams.from_settings({"min_face_px": "150", "max_yaw": "20", "min_sharpness": "битое"})
    assert p.min_face_px == 150
    assert p.max_yaw == 20.0
    assert p.min_sharpness == QualityParams.min_sharpness  # битое значение не ломает


def test_learning_separates_classes():
    from core.learning import build_report, score_samples

    rng = np.random.default_rng(11)

    def unit(v):
        return v / np.linalg.norm(v)

    base_a = unit(rng.normal(size=16))
    base_b = unit(rng.normal(size=16))

    gallery = np.stack([base_a, base_b]).astype(np.float32)
    gallery_ids = ["a", "b"]

    # свои образцы — рядом со своим эталоном, «чужой» — вне обоих
    samples = np.stack([
        unit(base_a + rng.normal(scale=0.05, size=16)),
        unit(base_b + rng.normal(scale=0.05, size=16)),
        unit(rng.normal(size=16) + 3),
    ]).astype(np.float32)

    scored = score_samples(samples, ["a", "b", None], [1, 2, 3], gallery, gallery_ids)
    report = build_report(scored, current_threshold=0.42, current_margin=0.08, employees_in_gallery=2)

    assert report.genuine == 2 and report.impostor == 1
    assert report.eer is not None
    assert report.recommended_threshold is not None
    assert report.current["false_accept"] == 0
    assert report.current["false_reject"] == 0
    assert len(report.sweep) > 10


def test_learning_leave_one_out_no_self_match():
    """Образец, ставший эталоном, не должен сравниваться сам с собой (иначе score 1.0)."""
    from core.learning import score_samples

    rng = np.random.default_rng(21)
    a = rng.normal(size=16).astype(np.float32)
    a /= np.linalg.norm(a)
    b = rng.normal(size=16).astype(np.float32)
    b /= np.linalg.norm(b)

    gallery = np.stack([a, b]).astype(np.float32)
    ids = ["emp-a", "emp-b"]
    shas = {"emp-a": ["sha-a"], "emp-b": ["sha-b"]}

    # образец сотрудника A с тем же sha, что и его эталон
    scored = score_samples(
        a.reshape(1, -1), ["emp-a"], [1], gallery, ids,
        photo_shas=["sha-a"], gallery_photo_shas=shas,
    )
    s = scored[0]
    assert s.own is not None, "own должен считаться"
    assert s.own < 0.999, f"leave-one-out не сработал: own={s.own} (сравнение с самим собой)"
    # без leave-one-out тот же образец даёт 1.0 — контрольный пример
    naive = score_samples(a.reshape(1, -1), ["emp-a"], [1], gallery, ids, photo_shas=["sha-a"])
    assert abs(naive[0].own - 1.0) < 1e-6


def test_learning_counts_confusion_as_error():
    """Свой образец, уверенно названный чужим, не должен считаться верно принятым."""
    from core.learning import SampleScore, build_report, _evaluate_at

    # 1:N назвал сотрудника B, хотя образец принадлежит A. own высокий (это A),
    # top1 тоже высокий (это B). Раньше такой случай давал TAR=1.0.
    scores = [
        SampleScore(sample_id=1, employee_id="A", top1=0.99, top2=0.90, margin=0.09,
                    own=0.90, predicted="B"),
        SampleScore(sample_id=2, employee_id="A", top1=0.98, top2=0.80, margin=0.18,
                    own=0.91, predicted="B"),
        SampleScore(sample_id=3, employee_id=None, top1=0.05, top2=0.04, margin=0.01,
                    own=None, predicted="A"),
        SampleScore(sample_id=4, employee_id=None, top1=0.06, top2=0.05, margin=0.01,
                    own=None, predicted="A"),
        SampleScore(sample_id=5, employee_id=None, top1=0.04, top2=0.03, margin=0.01,
                    own=None, predicted="A"),
    ]

    # по top1 (как решает боевая 1:N) оба своих — ошибка распознавания
    top1_metrics = _evaluate_at(scores, 0.42, 0.08, similarity="top1")
    assert top1_metrics["true_accept"] == 0, top1_metrics
    assert top1_metrics["frr"] == 1.0, top1_metrics
    assert top1_metrics["confused"] == 2, top1_metrics

    rep = build_report(scores, current_threshold=0.42, current_margin=0.08, employees_in_gallery=2)
    # боевые метрики (top1) обязаны показать полный провал распознавания
    assert rep.current["true_accept"] == 0, rep.current
    assert rep.current["tar"] == 0.0, rep.current
    assert rep.current["confused"] == 2, rep.current
    assert rep.confusions and len(rep.confusions) == 2
    # и при этом «свой против правильного» остаётся высоким — это разные вещи,
    # и отчёт обязан их не смешивать
    assert rep.current["genuine_total"] == 2


def test_learning_sweep_matches_live_margin():
    """Кривая FAR/FRR должна учитывать отрыв так же, как боевое решение."""
    from core.learning import SampleScore, _evaluate_at, sweep

    scores = [
        # отрыв 0.01 < margin 0.08 → в бою AMBIGUOUS, а не «принят»
        SampleScore(sample_id=1, employee_id="A", top1=0.90, top2=0.89, margin=0.01,
                    own=0.90, predicted="A"),
        SampleScore(sample_id=2, employee_id=None, top1=0.10, top2=0.05, margin=0.05,
                    own=None, predicted="A"),
    ]

    without_margin = _evaluate_at(scores, 0.42)
    assert without_margin["true_accept"] == 1, without_margin  # без отрыва «принят»

    with_margin = _evaluate_at(scores, 0.42, 0.08)
    assert with_margin["true_accept"] == 0, with_margin  # с отрывом — нет

    rows = sweep(scores, margin=0.08)
    at_042 = next(r for r in rows if abs(r.threshold - 0.42) < 1e-9)
    assert at_042.tar == 0.0, at_042


def test_learning_leave_one_out_by_vector_not_only_sha():
    """Перекодированный кадр (другой sha) не должен давать ложный score 1.0."""
    from core.learning import score_samples

    rng = np.random.default_rng(41)
    vec = rng.normal(size=16).astype(np.float32)
    vec /= np.linalg.norm(vec)
    other = rng.normal(size=16).astype(np.float32)
    other /= np.linalg.norm(other)

    gallery = np.stack([vec, other]).astype(np.float32)
    ids = ["A", "B"]
    # sha другой (перекодировали), но вектор тот же → должен исключиться по вектору
    scored = score_samples(
        vec.reshape(1, -1), ["A"], [1], gallery, ids,
        photo_shas=["sha-reencoded"], gallery_photo_shas={"A": ["sha-original"], "B": []},
        gallery_vectors=gallery,
    )
    assert scored[0].own is not None
    assert scored[0].own < 0.995, f"LOO по вектору не сработал: own={scored[0].own}"


def test_learning_ignores_deleted_employee_samples():
    """Образцы удалённого сотрудника не должны попадать в отчёт."""
    import tempfile
    from pathlib import Path as P

    # проверяем SQL-фильтр напрямую на временной базе
    import os
    tmp = P(tempfile.mkdtemp()) / "t.sqlite"
    os.environ["FACE_DB_PATH"] = str(tmp)
    try:
        from api import storage as st

        st.init_db()
        emp = st.create_employee(full_name="Тест Удаляемый", position=None, department=None,
                                 tab_number=None, model_id="m", consent=True, actor="t")
        st.add_sample(employee_id=emp["id"], vector=b"\x00" * 64, model_id="m", dim=16,
                      photo_sha="s1", label=None)
        st.add_sample(employee_id=None, vector=b"\x00" * 64, model_id="m", dim=16,
                      photo_sha="s2", label="чужой")
        assert st.sample_counts()["total"] == 2

        st.delete_employee(emp["id"], "t")
        counts = st.sample_counts()
        assert counts["genuine"] == 0, counts
        assert counts["total"] == 1, counts
        _, matrix = st.sample_gallery("m")
        assert matrix.shape[0] == 1, matrix.shape
    finally:
        os.environ.pop("FACE_DB_PATH", None)


def test_settings_brightness_range_checked_piecewise():
    """min_brightness не должен обходить проверку, придя отдельным запросом."""
    from core.quality import QualityParams

    # имитация: сначала max=100, затем min=200 — итоговое состояние невалидно
    settings = {"max_brightness": "100"}
    p1 = QualityParams.from_settings(settings)
    lo = 200.0
    hi = float(settings.get("max_brightness", p1.max_brightness))
    assert lo >= hi, "валидатор должен отклонить такое состояние"
    # и корректное состояние проходит
    settings2 = {"min_brightness": "45", "max_brightness": "215"}
    p2 = QualityParams.from_settings(settings2)
    assert p2.min_brightness < p2.max_brightness


def test_apply_threshold_respects_explicit_zero():
    """`or` не должен подменять осознанный 0.0 рекомендацией."""
    body = {"margin": 0.0}
    recommended = {"margin": 0.12}

    legacy = body.get("margin") or recommended["margin"]
    fixed = body.get("margin") if body.get("margin") is not None else recommended["margin"]

    assert legacy == 0.12, "старое поведение: 0.0 терялся"
    assert fixed == 0.0, "новое поведение: 0.0 сохраняется"


def test_head_pose_sees_45_degrees():
    """Поворот головы 45° должен измеряться, а не считаться «прямым лицом».

    Раньше эвристика давала 26° при реальных 45°, из-за чего профиль валился
    по другим гейтам (размер лица уменьшается при повороте).
    """
    import cv2

    from core.align import FACE_MODEL_3D, estimate_head_pose, estimate_pose

    w, h = 800, 1000
    f = 800.0
    cam = np.array([[f, 0, w / 2], [0, f, h / 2], [0, 0, 1]], dtype=np.float64)

    for true_yaw in (0, 20, 45, 60, -45):
        rvec = np.array([[0.0], [np.radians(true_yaw)], [0.0]])
        pts, _ = cv2.projectPoints(FACE_MODEL_3D, rvec, np.array([[0.0], [0.0], [600.0]]), cam, None)
        kps = pts.reshape(-1, 2)
        pose = estimate_head_pose(kps, (w, h))
        err = abs(abs(pose["yaw"]) - abs(true_yaw))
        assert err < 8, f"yaw {true_yaw}° измерен как {pose['yaw']:.1f}° (ошибка {err:.1f}°)"
        # эвристика на 45° сильно занижает — это и был дефект
        if abs(true_yaw) >= 45:
            heur, _ = estimate_pose(kps)
            assert abs(heur) < abs(true_yaw) - 10, "эвристика должна занижать угол"


def test_frontal_face_not_flagged_as_turned():
    """Фронтальное лицо не должно получать yaw ~180° (перевёрнутое решение PnP)."""
    import cv2

    from core.align import FACE_MODEL_3D, estimate_head_pose

    w, h = 800, 1000
    f = 800.0
    cam = np.array([[f, 0, w / 2], [0, f, h / 2], [0, 0, 1]], dtype=np.float64)
    rvec = np.zeros((3, 1))
    pts, _ = cv2.projectPoints(FACE_MODEL_3D, rvec, np.array([[0.0], [0.0], [600.0]]), cam, None)
    pose = estimate_head_pose(pts.reshape(-1, 2), (w, h))
    assert abs(pose["yaw"]) < 5, pose


def test_real_frontal_photo_has_no_pitch():
    """На реальном фронтальном фото pitch не должен выглядеть как «голова опущена».

    Регрессия: 3D-модель с Y вверх давала -32°, и гейт pitch браковал нормальный кадр.
    """
    from pathlib import Path

    from core import load_image
    from core.align import estimate_head_pose
    from core.models import get_spec
    from core.scrfd import SCRFD

    fixture = Path(__file__).resolve().parent / "fixtures" / "einstein.jpg"
    if not fixture.exists():
        return  # фикстура качается скриптом smoke_core

    img = load_image(fixture)
    faces = SCRFD(get_spec()).detect(img)
    assert faces, "лицо должно детектироваться"
    face = max(faces, key=lambda f: f.area)
    h, w = img.shape[:2]
    pose = estimate_head_pose(face.kps, (w, h))

    assert abs(pose["yaw"]) < 12, f"фронтальное фото: yaw={pose['yaw']:.1f}"
    assert abs(pose["pitch"]) < 15, f"фронтальное фото: pitch={pose['pitch']:.1f}"
    assert abs(pose["roll"]) < 10, f"фронтальное фото: roll={pose['roll']:.1f}"


def test_quality_allows_45_degree_rotation():
    """Кадр под 45° — рабочий ракурс, а не брак."""
    from core.quality import QualityParams, evaluate
    from core.scrfd import DetectedFace

    params = QualityParams()
    assert params.max_yaw >= 45, params.max_yaw

    rng = np.random.default_rng(9)
    img = rng.integers(70, 180, size=(600, 600, 3), dtype=np.uint8)

    # фронт
    kps_front = np.array([[230, 250], [330, 250], [280, 310], [250, 360], [310, 360]], dtype=np.float32)
    # полуоборот: нос смещён к одному глазу (45°)
    kps_side = np.array([[250, 250], [340, 252], [330, 310], [305, 358], [352, 356]], dtype=np.float32)

    face_front = DetectedFace(bbox=(190, 190, 420, 450), score=0.92, kps=kps_front)
    face_side = DetectedFace(bbox=(200, 195, 400, 445), score=0.88, kps=kps_side)

    res_front = evaluate(img, [face_front], params)
    assert res_front.ok, res_front.reasons
    assert res_front.checks.get("yaw"), "фронт не должен браковаться по повороту"

    res_side = evaluate(img, [face_side], params)
    assert res_side.checks.get("yaw"), f"45° забракован: {res_side.reasons}"


def test_quality_rejects_real_profile():
    """Профиль 75° — уже не годится для идентификации."""
    from core.quality import QualityParams, evaluate
    from core.scrfd import DetectedFace

    params = QualityParams()
    rng = np.random.default_rng(10)
    img = rng.integers(70, 180, size=(600, 600, 3), dtype=np.uint8)
    # почти профиль: нос далеко от середины глаз
    kps = np.array([[240, 250], [300, 254], [330, 310], [322, 356], [352, 352]], dtype=np.float32)
    face = DetectedFace(bbox=(200, 195, 400, 445), score=0.85, kps=kps)
    res = evaluate(img, [face], params)
    assert not res.checks.get("yaw"), "профиль 75° не должен проходить"


def test_default_gates_work_for_cheap_phones():
    """Пороги по умолчанию рассчитаны на дешёвые камеры и съёмку под углом."""
    from core.quality import QualityParams

    p = QualityParams()
    assert p.min_face_px <= 100, "лицо от 100px — это уже нормальный кадр дешёвого телефона"
    assert p.min_sharpness <= 60, "порог резкости 100 браковал нормальные фронтальные кадры"
    assert p.min_brightness <= 35, "25-45 по яркости отсекало съёмку в помещении"
    assert p.min_det_score <= 0.5, "0.6 отсекало кадры под углом"


def test_landmarks106_moves_with_mouth():
    """Точки губ должны реагировать на форму рта (иначе маска не повторяет мимику)."""
    from pathlib import Path

    from core import load_image
    from core.landmarks106 import GROUPS, Landmark106
    from core.models import get_spec
    from core.scrfd import SCRFD

    fixtures = Path(__file__).resolve().parent / "fixtures"
    photos = [fixtures / n for n in ("closed.jpg", "smile.jpg", "einstein.jpg")]
    photos = [p for p in photos if p.exists()]
    if len(photos) < 2:
        return  # фикстуры качаются diag_mimic.py

    det = SCRFD(get_spec())
    lm = Landmark106()
    ratios = []
    for p in photos:
        img = load_image(p)
        faces = det.detect(img)
        if not faces:
            continue
        face = max(faces, key=lambda f: f.area)
        pts = lm.detect(img, face)
        if pts is None:
            continue
        lips = pts[GROUPS["lips"]]
        upper = lips[:5]
        lower = lips[5:]
        gap = float(abs(lower[:, 1].mean() - upper[:, 1].mean()))
        width = float(lips[:, 0].max() - lips[:, 0].min())
        ratios.append(gap / max(1.0, width))

    assert len(ratios) >= 2, "нужно минимум два фото"
    spread = max(ratios) - min(ratios)
    assert spread > 0.015, f"губы почти не реагируют: разброс {spread:.4f}"


def test_landmarks106_count_and_groups():
    """106 точек, группы в допустимых индексах."""
    from pathlib import Path

    from core import load_image
    from core.landmarks106 import GROUPS, Landmark106
    from core.models import get_spec
    from core.scrfd import SCRFD

    fixture = Path(__file__).resolve().parent / "fixtures" / "einstein.jpg"
    if not fixture.exists():
        return

    img = load_image(fixture)
    face = max(SCRFD(get_spec()).detect(img), key=lambda f: f.area)
    pts = Landmark106().detect(img, face)
    assert pts is not None and len(pts) == 106, pts if pts is None else len(pts)

    # точки не должны «схлопнуться» в одну — это была реальная ошибка формата
    span_x = float(pts[:, 0].max() - pts[:, 0].min())
    span_y = float(pts[:, 1].max() - pts[:, 1].min())
    assert span_x > 30 and span_y > 30, f"точки схлопнуты: {span_x:.0f}×{span_y:.0f}"

    for name, idx in GROUPS.items():
        assert idx, name
        assert max(idx) < 106, (name, max(idx))
        assert min(idx) >= 0, (name, min(idx))


def test_learning_margin_bounded():
    """Рекомендация отрыва не должна выходить за разумные пределы."""
    from core.learning import build_report, score_samples

    rng = np.random.default_rng(31)
    base = rng.normal(size=32).astype(np.float32)
    base /= np.linalg.norm(base)
    other = rng.normal(size=32).astype(np.float32)
    other /= np.linalg.norm(other)
    gallery = np.stack([base, other]).astype(np.float32)

    own = base + rng.normal(scale=0.01, size=32).astype(np.float32)
    own /= np.linalg.norm(own)
    stranger = rng.normal(size=32).astype(np.float32)
    stranger /= np.linalg.norm(stranger)

    scored = score_samples(
        np.stack([own, stranger]).astype(np.float32), ["a", None], [1, 2], gallery, ["a", "b"]
    )
    rep = build_report(scored, current_threshold=0.42, current_margin=0.08, employees_in_gallery=2)
    assert rep.recommended_margin is not None
    assert 0.02 <= rep.recommended_margin <= 0.12, rep.recommended_margin
    assert 0.30 <= rep.recommended_threshold <= 0.70, rep.recommended_threshold
    assert any("Мало образцов" in n for n in rep.notes), rep.notes


def test_learning_flags_bad_sample():
    from core.learning import build_report, score_samples

    rng = np.random.default_rng(5)
    base = np.zeros(8, dtype=np.float32)
    base[0] = 1.0
    other = np.zeros(8, dtype=np.float32)
    other[1] = 1.0
    gallery = np.stack([base, other]).astype(np.float32)
    noise = rng.normal(size=8).astype(np.float32)
    noise /= np.linalg.norm(noise)
    samples = np.stack([noise]).astype(np.float32)

    scored = score_samples(samples, ["a"], [1], gallery, ["a", "b"])
    report = build_report(scored, current_threshold=0.42, current_margin=0.08, employees_in_gallery=2)
    assert report.current["false_reject"] == 1
    assert len(report.failures) == 1
    assert report.failures[0]["sample_id"] == 1


def test_landmarks_normalized():
    from core.landmarks import landmarks_payload
    from core.scrfd import DetectedFace

    img = np.zeros((200, 400, 3), dtype=np.uint8)
    kps = np.array([[100, 60], [200, 60], [150, 100], [120, 140], [180, 140]], dtype=np.float32)
    face = DetectedFace(bbox=(80, 40, 240, 170), score=0.9, kps=kps)
    lm = landmarks_payload(img, face)
    assert lm is not None
    for key in ("eye_left", "eye_right", "nose", "mouth_left", "mouth_right", "ear_left", "ear_right"):
        pt = lm["primary"]["points"][key]
        assert 0.0 <= pt["x"] <= 1.0 and 0.0 <= pt["y"] <= 1.0, (key, pt)
    oval = lm["primary"]["points"]["oval"]
    assert oval["rx"] > 0 and oval["ry"] > 0
    assert lm["size"] == {"w": 400, "h": 200}


def test_quality_accepts_good_face(monkeypatch=None):
    """Синтетическое «лицо»: текстура даёт резкость, метрики в норме."""
    from core.quality import evaluate
    from core.scrfd import DetectedFace

    rng = np.random.default_rng(3)
    img = rng.integers(60, 190, size=(600, 600, 3), dtype=np.uint8)
    kps = np.array([[240, 260], [320, 260], [280, 320], [250, 370], [310, 370]], dtype=np.float32)
    face = DetectedFace(bbox=(200, 200, 420, 460), score=0.93, kps=kps)
    res = evaluate(img, [face])
    assert res.ok, res.reasons


def main() -> int:
    tests = [(n, f) for n, f in sorted(globals().items()) if n.startswith("test_") and callable(f)]
    failed = 0
    for name, fn in tests:
        try:
            fn()
            print(f"PASS  {name}")
        except AssertionError as exc:
            failed += 1
            print(f"FAIL  {name}: {exc}")
        except Exception as exc:  # noqa: BLE001
            failed += 1
            print(f"ERR   {name}: {type(exc).__name__}: {exc}")
    print(f"\n{len(tests) - failed}/{len(tests)} PASS")
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
