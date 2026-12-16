#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Слить RESULT волны в JOURNAL.json (без apply на прод).

  python tools/passport_content_merge_wave.py --wave 1
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

OUT = Path(__file__).resolve().parents[1] / "tests" / "reports" / "passport_content"
BATCH_DIR = OUT / "batches"
JOURNAL = OUT / "JOURNAL.json"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--wave", type=int, required=True)
    args = ap.parse_args()

    results = sorted(BATCH_DIR.glob(f"wave{args.wave:02d}-batch*-RESULT.json"))
    expected = list(BATCH_DIR.glob(f"wave{args.wave:02d}-batch[0-9][0-9].json"))
    expected = [p for p in expected if "RESULT" not in p.name]
    print(f"RESULT {len(results)}/{len(expected)}")

    journal = json.loads(JOURNAL.read_text(encoding="utf-8")) if JOURNAL.exists() else {"entries": {}, "waves": []}
    n_in = n_out = n_photo = n_create = n_attach = n_skip = 0
    for rp in results:
        data = json.loads(rp.read_text(encoding="utf-8"))
        for it in data.get("items") or []:
            key = it.get("abs_original") or it.get("abs_renamed")
            if not key:
                continue
            journal.setdefault("entries", {})[key] = {
                **it,
                "wave": args.wave,
                "result_file": str(rp),
                "applied": journal.get("entries", {}).get(key, {}).get("applied", False),
            }
            cm = it.get("crm_match") or {}
            if cm.get("in_crm"):
                n_in += 1
            else:
                n_out += 1
            if it.get("attach_as_photo") or it.get("doc_kind") == "equipment_photo":
                n_photo += 1
            act = it.get("action")
            if act == "create_and_attach":
                n_create += 1
            elif act == "attach":
                n_attach += 1
            elif act == "skip":
                n_skip += 1

    for w in journal.get("waves") or []:
        if w.get("wave") == args.wave:
            w["merged"] = True
            w["result_files"] = [str(p) for p in results]
            w["stats"] = {
                "results": len(results),
                "in_crm": n_in,
                "not_in_crm": n_out,
                "photos": n_photo,
                "attach": n_attach,
                "create_and_attach": n_create,
                "skip": n_skip,
            }

    JOURNAL.write_text(json.dumps(journal, ensure_ascii=False, indent=2), encoding="utf-8")
    summary = {
        "wave": args.wave,
        "result_files": len(results),
        "expected_batches": len(expected),
        "in_crm": n_in,
        "not_in_crm": n_out,
        "photos": n_photo,
        "attach": n_attach,
        "create_and_attach": n_create,
        "skip": n_skip,
        "complete": len(results) >= len(expected) and len(expected) > 0,
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 0 if summary["complete"] else 2


if __name__ == "__main__":
    raise SystemExit(main())
