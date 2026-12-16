#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Подготовка волны разбора паспортов по содержимому.

  python tools/passport_content_prep.py
  → tests/reports/passport_content/
       CRM-NAMES.json
       JOURNAL.json
       batches/batch-01.json … batch-10.json
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
from osv01_vs_equipment_reconcile import ssh_connect, ssh_psql  # noqa: E402
from passport_attach_batch import collect_candidates  # noqa: E402

OUT = Path(__file__).resolve().parents[1] / "tests" / "reports" / "passport_content"
BATCH_DIR = OUT / "batches"
WAVE_SIZE = 100  # 10 агентов × 10 файлов
FILES_PER_BATCH = 10


def load_crm(ssh):
    raw = ssh_psql(
        ssh,
        r"""
COPY (
  SELECT 'equipment', id::text, name, coalesce(market_card_key,''),
         coalesce(attrs->>'full_name', attrs->>'osv_name', attrs->>'osv01_name',''),
         coalesce(brand,''), coalesce(model,''), coalesce(serial_number,''),
         coalesce(photo_url,'')
  FROM equipment WHERE deleted_at IS NULL AND coalesce(is_active,true)
  UNION ALL
  SELECT 'product', id::text, name, coalesce(market_card_key,''), '',
         '', '', '', coalesce(photo_url,'')
  FROM products WHERE deleted_at IS NULL
) TO STDOUT WITH (FORMAT text, DELIMITER E'\t', NULL '')
""",
        "crm",
    )
    items = []
    for line in raw.splitlines():
        if not line.strip():
            continue
        p = line.split("\t")
        while len(p) < 9:
            p.append("")
        items.append(
            {
                "kind": p[0],
                "id": int(p[1]),
                "name": p[2],
                "market_card_key": p[3] or None,
                "full_name": p[4] or None,
                "brand": p[5] or None,
                "model": p[6] or None,
                "serial": p[7] or None,
                "photo_url": p[8] or None,
            }
        )
    return items


def main() -> int:
    OUT.mkdir(parents=True, exist_ok=True)
    BATCH_DIR.mkdir(parents=True, exist_ok=True)

    cands = collect_candidates()
    by_abs = {c["abs"]: c for c in cands}
    files = sorted(by_abs.values(), key=lambda x: x["abs"].lower())
    print(f"candidates: {len(files)}")

    ssh = ssh_connect()
    try:
        crm = load_crm(ssh)
    finally:
        ssh.close()
    (OUT / "CRM-NAMES.json").write_text(
        json.dumps(crm, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    print(f"crm names: {len(crm)}")

    journal_path = OUT / "JOURNAL.json"
    if journal_path.exists():
        journal = json.loads(journal_path.read_text(encoding="utf-8"))
    else:
        journal = {"entries": {}, "waves": []}

    # pick next unprocessed (учитываем и исходный, и переименованный путь)
    done: set[str] = set()
    for k, ent in (journal.get("entries") or {}).items():
        if k:
            done.add(k)
        if isinstance(ent, dict):
            for field in ("abs_original", "abs_renamed"):
                v = ent.get(field)
                if v:
                    done.add(v)
    pending = [f for f in files if f["abs"] not in done]
    wave = pending[:WAVE_SIZE]
    print(f"pending={len(pending)} wave={len(wave)} done_paths={len(done)}")

    # не плодить пустые волны: следующий номер = max(существующих)+1
    existing = [w.get("wave") or 0 for w in journal.get("waves") or []]
    wave_id = (max(existing) if existing else 0) + 1
    # если последняя волна ещё без RESULT — не дублировать
    last = (journal.get("waves") or [{}])[-1] if journal.get("waves") else {}
    if last.get("wave") == wave_id - 1 and not last.get("merged") and last.get("file_count"):
        print(f"WARNING: wave {last.get('wave')} not merged yet; still cutting wave {wave_id}")
    batches = []
    for i in range(0, len(wave), FILES_PER_BATCH):
        chunk = wave[i : i + FILES_PER_BATCH]
        bi = i // FILES_PER_BATCH + 1
        batch = {
            "wave": wave_id,
            "batch": bi,
            "files": chunk,
            "instructions": {
                "crm_names": str(OUT / "CRM-NAMES.json"),
                "journal": str(journal_path),
                "batch_result": str(BATCH_DIR / f"wave{wave_id:02d}-batch{bi:02d}-RESULT.json"),
            },
        }
        bp = BATCH_DIR / f"wave{wave_id:02d}-batch{bi:02d}.json"
        bp.write_text(json.dumps(batch, ensure_ascii=False, indent=2), encoding="utf-8")
        batches.append(str(bp))
        print(f"  wrote {bp.name} ({len(chunk)} files)")

    journal.setdefault("waves", []).append(
        {"wave": wave_id, "batch_files": batches, "file_count": len(wave)}
    )
    journal_path.write_text(json.dumps(journal, ensure_ascii=False, indent=2), encoding="utf-8")
    (OUT / f"WAVE-{wave_id:02d}-MANIFEST.json").write_text(
        json.dumps({"wave": wave_id, "batches": batches, "count": len(wave)}, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    print(f"WAVE {wave_id}: {len(batches)} batches")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
