"""Разделяет набор деплоя: мои правки Тинга против чужих правок.

Нужно, чтобы залить только то, что относится к иконкам и починке 404,
не выкатывая 26 непроверенных коммитов чужой работы.
"""
import json
import sys

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

d = json.load(open("tests/reports/ASSET-SYNC-REPORT.json", encoding="utf-8"))
to_upload = [x.get("path") if isinstance(x, dict) else x for x in d["to_upload"]]

TING = [
    "public/assets/icons/ting-sprite.svg",
    "public/assets/js/ting_icon_paths.js",
    "public/assets/js/ting_icons.js",
    "public/assets/css/ting.css",
    "public/assets/css/ting-tv.css",
    "public/assets/js/ting_media_profile.js",
    "public/assets/js/ting_page.js",
    "public/assets/js/huginn_ting.js",
    "public/h/index.html",
    "public/h/sw.js",
    "public/index.html",
    "public/sw.js",
    "public/ting/index.html",
    "public/ting-tv/index.html",
]

ting_set = []
other_set = []
for p in to_upload:
    (ting_set if p in TING else other_set).append(p)

print(f"=== ТИНГ ({len(ting_set)}) — заливаем ===")
for p in ting_set:
    print("  ", p)

print(f"\n=== ЧУЖОЕ ({len(other_set)}) — НЕ трогаем ===")
for p in other_set:
    print("  ", p)
