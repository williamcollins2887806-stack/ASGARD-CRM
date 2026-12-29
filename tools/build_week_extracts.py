#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Собрать читаемые выжимки из week-data.json для агентов-аналитиков."""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "tests" / "reports" / "week-mimir-olav"
data = json.loads((OUT / "week-data.json").read_text(encoding="utf-8"))

summary = {
    "convs": len(data.get("convs") or []),
    "runs": len(data.get("runs") or []),
    "traces": len(data.get("traces") or []),
    "live": len(data.get("live") or []),
    "liveMsgs": len(data.get("liveMsgs") or []),
    "aiLog": len(data.get("aiLog") or []),
}

# 1. По беседе — текстовый файл
for c in data.get("convs") or []:
    cid = c["id"]
    lines = []
    meta = c.get("metadata") or {}
    lines.append(f"# Беседа {cid} — {c.get('title')}")
    lines.append(f"user: {c.get('user_id')} / {c.get('user_name')} / {c.get('user_role')}")
    lines.append(f"metadata: {json.dumps(meta, ensure_ascii=False)}")
    lines.append(f"messages_total: {c.get('message_count')} | last: {c.get('last_message_at')}")
    lines.append("")
    for m in (c.get("messages") or []):
        if not m:
            continue
        lines.append(f"--- [{m.get('created_at')}] {m.get('role')} (id={m.get('id')}) ---")
        lines.append(str(m.get("content") or ""))
        md = m.get("metadata")
        if md:
            s = json.dumps(md, ensure_ascii=False)
            lines.append("META: " + (s[:3000] if len(s) > 3000 else s))
        lines.append("")
    (OUT / f"conv-{cid}.md").write_text("\n".join(lines), encoding="utf-8")

# 2. Прогоны чата — короткая сводка + полный json
run_lines = ["id\tstatus\tstep\ttender\tpending_tool\terror\tstarted\tfinished"]
for r in data.get("runs") or []:
    run_lines.append("\t".join(str(r.get(k) or "") for k in (
        "id", "status", "step", "tender_id", "pending_tool", "error_text", "started_at", "finished_at")))
(OUT / "runs.tsv").write_text("\n".join(run_lines), encoding="utf-8")

# 3. Трассы — jsonl
tr = []
for t in data.get("traces") or []:
    tr.append(json.dumps({
        "id": t.get("id"), "level": t.get("level"), "status": t.get("status"),
        "question": (t.get("question") or "")[:300],
        "iterations": t.get("iterations"), "duration_ms": t.get("duration_ms"),
        "conversation_id": t.get("conversation_id"), "user_id": t.get("user_id"),
        "tool_calls": [{"name": x.get("name"), "ok": x.get("ok"), "ms": x.get("ms"),
                        "chars": x.get("result_chars"), "err": x.get("error")}
                       for x in (t.get("tool_calls") or [])],
        "checklist": [(x.get("id"), x.get("done")) for x in (t.get("checklist") or [])],
        "notes": len(t.get("notes") or []),
        "error_text": t.get("error_text"),
    }, ensure_ascii=False))
(OUT / "traces.jsonl").write_text("\n".join(tr), encoding="utf-8")

# 4. Олав — сессии и сообщения
live_lines = []
for s in data.get("live") or []:
    live_lines.append(json.dumps({
        "id": s.get("id"), "user": s.get("user_name"), "role": s.get("user_role"),
        "status": s.get("status"), "started_at": s.get("started_at"), "ended_at": s.get("ended_at"),
        "active_seconds": s.get("active_seconds"), "billed_seconds": s.get("billed_seconds"),
        "standby_seconds": s.get("standby_seconds"), "cost_rub": s.get("cost_rub"),
        "delegations": s.get("delegation_count"), "error": s.get("error_text"),
        "metadata": s.get("metadata"),
    }, ensure_ascii=False))
(OUT / "live-sessions.jsonl").write_text("\n".join(live_lines), encoding="utf-8")

lm = []
for m in data.get("liveMsgs") or []:
    lm.append(json.dumps({
        "id": m.get("id"), "conv": m.get("conversation_id"), "title": m.get("title"),
        "role": m.get("role"), "created_at": m.get("created_at"),
        "content": str(m.get("content") or "")[:4000],
        "metadata": m.get("metadata"),
    }, ensure_ascii=False))
(OUT / "live-messages.jsonl").write_text("\n".join(lm), encoding="utf-8")

print(json.dumps(summary, ensure_ascii=False, indent=2))
print("conv files:", len(list(OUT.glob("conv-*.md"))))
