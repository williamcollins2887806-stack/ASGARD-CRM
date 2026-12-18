"""Ставит ?v= статическим импортам модулей ASGARD OIL равным SHELL_VERSION из public/sw.js.

Модули игры импортируются с ?v=<V>, и V обязан совпадать с версией оболочки:
иначе bump_shell_version поднимет оболочку, а игра останется на старом кэше.

Историческая справка: раньше здесь был `const V = '<ver>'` и динамический
`await import(...)`. Top-level await требует Chrome 89 / iOS 15 — на старых
WebView модуль падал целиком, и игрок видел синий фон вместо игры. Вернули
статические импорты; версия теперь живёт прямо в строке import.
"""
from pathlib import Path
import re
import shutil

ROOT = Path(__file__).resolve().parent.parent
SW = ROOT / 'public' / 'sw.js'
SRC = ROOT / 'public' / 'game' / 'oil-asgard'
DST = ROOT / 'public' / 'm' / 'game' / 'oil-asgard'

ver = re.search(r"SHELL_VERSION = '([0-9.]+)'", SW.read_text(encoding='utf-8')).group(1)
print('SHELL_VERSION =', ver)

# Источник истины — public/game/oil-asgard/. Копия под /m/game/ обязана
# совпадать целиком: иначе правка index.html (шрифты, fail-overlay) доезжает
# только на /game/, а телефон открывает /m/game/ со старым багом.
DST.mkdir(parents=True, exist_ok=True)
shutil.copy2(SRC / 'index.html', DST / 'index.html')
print('sync index.html -> m/game/oil-asgard/')

IMPORT_RE = re.compile(r"(import\s*\{[^}]*\}\s*from\s*'\./js/[^']*\.js)\?v=[^']*'")

for p in (SRC / 'index.html', DST / 'index.html'):
    t = p.read_text(encoding='utf-8')
    new, n = IMPORT_RE.subn(lambda m: f"{m.group(1)}?v={ver}'", t)
    if n == 0:
        raise SystemExit(f"FAIL: в {p} не найдено ни одного статического import './js/*.js?v=...'")
    p.write_text(new, encoding='utf-8')
    print(f'OK {p.relative_to(ROOT)} -> {ver} ({n} импорт(ов))')

# game.js и viking.js живут в двух копиях (/game/ и /m/game/): синхронизируем.
for rel in ('js/game.js', 'js/render/viking.js', 'js/ui.js', 'js/core/state.js', 'js/core/jarls.js', 'styles.css'):
    s, d = SRC / rel, DST / rel
    if s.exists():
        d.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(s, d)
        print('sync', rel)
