"""Схемы ответов API (pydantic)."""

from __future__ import annotations

from pydantic import BaseModel, Field


class HealthOut(BaseModel):
    ok: bool
    version: str
    model_id: str
    model_label: str
    dim: int
    ort_threads: int
    max_side: int
    employees: int
    embeddings: int
    events: int
    photo_ttl_days: int
    models_available: list[str] = Field(default_factory=list)


class EmployeeOut(BaseModel):
    id: str
    full_name: str
    position: str | None = None
    department: str | None = None
    tab_number: str | None = None
    status: str = "active"
    model_id: str
    consent_at: str | None = None
    version: int = 1
    created_at: str
    updated_at: str
    embeddings: int = 0


class EmployeeCreateIn(BaseModel):
    full_name: str = Field(min_length=2, max_length=120)
    position: str | None = None
    department: str | None = None
    tab_number: str | None = None
    consent: bool = False


class CandidateOut(BaseModel):
    employee_id: str
    score: float
    name: str | None = None


class QualityOut(BaseModel):
    ok: bool
    checks: dict[str, bool] = Field(default_factory=dict)
    reasons: list[str] = Field(default_factory=list)
    metrics: dict[str, float] = Field(default_factory=dict)


class IdentifyOut(BaseModel):
    model_id: str
    decision: str
    reason: str = ""
    top1: float | None = None
    top2: float | None = None
    margin: float | None = None
    threshold: float | None = None
    required_margin: float | None = None
    candidates: list[CandidateOut] = Field(default_factory=list)
    quality: QualityOut | None = None
    faces_count: int = 0
    timings: dict[str, float] = Field(default_factory=dict)
    event_id: str | None = None
    image_sha: str | None = None
    preview: str | None = None
    landmarks: dict | None = None


class VerifyOut(BaseModel):
    model_id: str
    decision: str
    reason: str = ""
    score: float | None = None
    threshold: float | None = None
    employee_id: str | None = None
    employee_name: str | None = None
    quality: QualityOut | None = None
    timings: dict[str, float] = Field(default_factory=dict)
    event_id: str | None = None
    faces_count: int = 0
    landmarks: dict | None = None
    scores: list[float] = Field(default_factory=list)
    status: str | None = None


class SyncEventIn(BaseModel):
    local_uuid: str
    employee_id: str | None = None
    mode: str = "manual"
    status: str | None = None
    device_id: str | None = None
    client_time: str | None = None
    image_sha: str | None = None
    local_score: float | None = None
    margin: float | None = None
    candidates: list[dict] = Field(default_factory=list)
    reason: str | None = None
    actor: str | None = None


class SyncEventOut(BaseModel):
    local_uuid: str
    event_id: str
    status: str
    decision: str | None = None
    server_score: float | None = None
    duplicate: bool = False
    reason: str | None = None


class ThresholdsIn(BaseModel):
    """Пороги решения.

    strict=True: `true` не должен приезжать как 1.0 (это выключает распознавание),
    allow_inf_nan=False: NaN/Infinity не должны доходить до записи в БД и до JSON.
    """

    model_config = {"extra": "forbid"}

    threshold: float | None = Field(default=None, ge=0.0, le=1.0, strict=True, allow_inf_nan=False)
    margin: float | None = Field(default=None, ge=0.0, le=1.0, strict=True, allow_inf_nan=False)


class QualityGatesIn(BaseModel):
    """Гейты качества кадра. Диапазоны защищают от «выключить проверку одним числом»."""

    model_config = {"extra": "forbid"}

    min_face_px: int | None = Field(default=None, ge=40, le=1200, strict=True)
    min_sharpness: float | None = Field(default=None, ge=0.0, le=5000.0, strict=True, allow_inf_nan=False)
    min_det_score: float | None = Field(default=None, ge=0.0, le=1.0, strict=True, allow_inf_nan=False)
    min_brightness: float | None = Field(default=None, ge=0.0, le=255.0, strict=True, allow_inf_nan=False)
    max_brightness: float | None = Field(default=None, ge=0.0, le=255.0, strict=True, allow_inf_nan=False)
    max_yaw: float | None = Field(default=None, ge=0.0, le=90.0, strict=True, allow_inf_nan=False)
    max_roll: float | None = Field(default=None, ge=0.0, le=90.0, strict=True, allow_inf_nan=False)
