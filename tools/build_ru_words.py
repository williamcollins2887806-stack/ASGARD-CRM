#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Сборка словаря T9: общий русский + язык РП.

── Почему два слоя ──────────────────────────────────────────────────────
Общий частотный словарь нужен, чтобы подсказки работали с первого дня и на
любом слове («пришли», «сравни», «отчёт»). Но подсказывать он будет
литературный язык, а РП пишет короче и специфичнее: «тендер», «просчёт»,
«смета», «МТР», «ведомость». Поэтому частоты РП получают буст — при равной
длине начала побеждает слово, которое реально встречается в переписке.

── Источники ────────────────────────────────────────────────────────────
* `tools/_ru_50k.txt` — FrequencyWords (hermitdave, CC-BY-SA), 50 тыс. слов
  с частотами; скачивается `node tools/fetch_ru_words.js`.
* `tests/reports/_mimir-user-msgs.txt` — переписка РП с Мимиром
  (выгружается `node tools/dump_mimir_messages.js`).

── Как пополнять ────────────────────────────────────────────────────────
`python tools/build_ru_words.py` — пересобрать из накопленного.
Автоматически: `node tools/refresh_mimir_dictionary.js` (по cron/крону деплоя).
"""
from __future__ import annotations

import re
import sys
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "public" / "mobile-app" / "src" / "lib" / "ruWords.js"
GENERAL = ROOT / "tools" / "_ru_50k.txt"
CHATS = ROOT / "tests" / "reports" / "_mimir-user-msgs.txt"

WORD_RE = re.compile(r"[а-яё]{2,24}", re.IGNORECASE)

# Служебные слова: их быстрее набрать, чем выбрать из подсказки, а место в
# тройке они занимают впустую.
STOP = {
    "и", "в", "во", "не", "что", "он", "на", "я", "с", "со", "как", "а", "то",
    "все", "она", "так", "его", "но", "да", "ты", "к", "у", "же", "вы", "за",
    "бы", "по", "только", "ее", "мне", "было", "вот", "от", "меня", "еще",
    "нет", "о", "из", "ему", "теперь", "когда", "даже", "ну", "вдруг", "ли",
    "если", "уже", "или", "ни", "быть", "был", "него", "до", "вас", "нибудь",
    "опять", "уж", "вам", "ведь", "там", "потом", "себя", "ничего", "ей",
    "может", "они", "тут", "где", "есть", "надо", "ней", "для", "мы", "тебя",
    "их", "чем", "была", "сам", "чтоб", "без", "будто", "чего", "раз", "тоже",
    "себе", "под", "будет", "ж", "тогда", "кто", "этот", "того", "потому",
    "этого", "какой", "совсем", "ним", "здесь", "этом", "один", "почти",
    "мой", "тем", "чтобы", "нее", "были", "куда", "зачем", "всех", "никогда",
    "можно", "при", "наконец", "два", "об", "другой", "хоть", "после", "над",
    "больше", "тот", "через", "эти", "нас", "про", "всего", "них", "какая",
    "много", "разве", "три", "эту", "моя", "впрочем", "хорошо", "свою",
    "этой", "перед", "иногда", "лучше", "чуть", "том", "нельзя", "такой",
    "им", "более", "всегда", "конечно", "всю", "между", "ага",
    "ок", "окей", "привет", "спасибо", "пожалуйста", "здравствуйте",
}

MAX_WORDS = 12000


def clean(word: str) -> str:
    return word.lower().replace("ё", "е")


def load_general() -> Counter:
    """Общий словарь: `слово частота` в каждой строке."""
    if not GENERAL.exists():
        print("нет общего словаря:", GENERAL)
        print("скачать: node tools/fetch_ru_words.js")
        return Counter()
    c: Counter = Counter()
    for line in GENERAL.read_text(encoding="utf-8").splitlines():
        parts = line.strip().split(" ")
        if len(parts) != 2:
            continue
        raw, num = parts
        if not WORD_RE.fullmatch(raw):
            continue
        w = clean(raw)
        if len(w) < 3 or w in STOP:
            continue
        try:
            c[w] += int(num)
        except ValueError:
            continue
    return c


def load_chats() -> Counter:
    """Переписка РП: то, чем реально пишут в этой CRM."""
    if not CHATS.exists():
        return Counter()
    text = CHATS.read_text(encoding="utf-8")
    c: Counter = Counter()
    for m in WORD_RE.finditer(text):
        w = clean(m.group(0))
        if len(w) < 3 or w in STOP:
            continue
        c[w] += 1
    return c


def build() -> Counter:
    general = load_general()
    chats = load_chats()
    # Нормируем шкалы: у общего словаря миллионы вхождений, у чатов — единицы.
    # Приводим чаты к весу топа общего словаря, иначе язык РП в нём тонет.
    max_general = max(general.values()) if general else 1
    max_chat = max(chats.values()) if chats else 1
    scale = (max_general * 0.15) / max_chat if max_chat else 0

    merged: Counter = Counter()
    for w, n in general.items():
        merged[w] = n
    for w, n in chats.items():
        merged[w] += int(n * scale) + 200000
    return merged


def main() -> int:
    general = load_general()
    chats = load_chats()
    merged = build()
    if not merged:
        print("словарь пуст")
        return 1

    # Порог отбрасывает единичный мусор из чатов (артикулы, опечатки).
    words = [(w, n) for w, n in merged.items() if n >= 100]
    words.sort(key=lambda x: -x[1])
    words = words[:MAX_WORDS]
    print(f"слов: {len(words)} (общих {len(general)}, из чатов {len(chats)})")

    body = ",\n".join(f"  ['{w}', {n}]" for w, n in words)
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(
        "/**\n"
        " * ruWords.js — частотный словарь для подсказок T9 (сгенерирован).\n"
        " *\n"
        " * ── Два слоя ────────────────────────────────────────────────────────\n"
        " * 1. Общий русский: FrequencyWords `ru_50k` (hermitdave, CC-BY-SA) —\n"
        " *    чтобы подсказки работали на любом обычном слове с первого дня.\n"
        " * 2. Язык РП: переписка с Мимиром — «тендер», «просчёт», «смета»,\n"
        " *    «МТР». Эти слова получают буст, иначе общий словарь их топит.\n"
        " *\n"
        " * Служебные слова исключены: их быстрее набрать, чем выбрать.\n"
        " * «ё» приведена к «е» — на клавиатуре это одна клавиша.\n"
        " *\n"
        " * Пересборка: `python tools/build_ru_words.py`\n"
        " * (перед этим: `node tools/fetch_ru_words.js` и\n"
        " *  `node tools/dump_mimir_messages.js`, если нужно обновить источники).\n"
        " */\n"
        "export const RU_WORDS = [\n"
        f"{body}\n"
        "];\n\n"
        "export const RU_WORD_COUNT = RU_WORDS.length;\n",
        encoding="utf-8",
    )
    print("записано:", OUT)
    return 0


if __name__ == "__main__":
    sys.exit(main())
