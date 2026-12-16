#!/usr/bin/env python3
"""
Точечная правка прод-версии src/index.js для Attendance 3.0.

Правило проекта: shell-файлы не перезаписываем целиком (protect-prod-shell).
Поэтому вставляем только два блока по уникальным якорям:

  1. регистрация трёх роутеров после field-pm;
  2. SPA-fallback /tablet/ после блока /m/.

Скрипт идемпотентен: повторный запуск ничего не дублирует.
"""
import io
import re
import sys

PATH = "/var/www/asgard-crm/src/index.js"

ROUTES_ANCHOR = "fastify.register(require('./routes/field-pm'),           { prefix: '/api/pm' });"

ROUTES_ADD = ROUTES_ANCHOR + """
// Attendance 3.0: планшет мастера, телефон рабочего, РП и админ-очередь.
fastify.register(require('./routes/attendance'),          { prefix: '/api/attendance' });
fastify.register(require('./routes/attendance-review'),   { prefix: '/api/pm/attendance' });
fastify.register(require('./routes/attendance-admin'),    { prefix: '/api/attendance-admin' });"""

TABLET_BLOCK = r"""
  // ─────────────────────────────────────────────────────────────────────────
  // Планшет мастера: /tablet/ (Attendance 3.0)
  //
  // Отдельная сборка из native/tablet-master → public/tablet/.
  // SPA-fallback обязателен: обновление страницы и прямые ссылки должны
  // открывать приложение, а не 404. Расширения статики отдаём как есть,
  // иначе .js/.css получат text/html.
  // ─────────────────────────────────────────────────────────────────────────
  if (url === '/tablet') {
    reply.redirect(301, '/tablet/');
    return;
  }

  if (url === '/tablet/' || (url.startsWith('/tablet/')
      && !url.match(/\.(js|css|png|jpg|jpeg|gif|svg|ico|woff2?|ttf|eot|webp|json|map|wasm|task|onnx)$/i))) {
    const tabletHtml = readTabletIndex();
    if (tabletHtml) {
      reply.type('text/html')
        .header('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0')
        .header('Pragma', 'no-cache')
        .header('Expires', '0')
        .send(tabletHtml);
      return;
    }
    reply.code(503).type('text/plain').send(
      'Планшет мастера не собран. Выполните: cd native/tablet-master && npm run build'
    );
    return;
  }
"""

HELPER = r"""
/**
 * index.html планшета читаем с диска с коротким кэшем.
 *
 * Почему не один раз при старте: планшет пересобирается чаще, и деплой новой
 * сборки не должен требовать рестарта. Файл маленький (~1 КБ).
 */
let tabletIndexCache = { html: '', at: 0 };

function readTabletIndex() {
  const now = Date.now();
  if (tabletIndexCache.html && now - tabletIndexCache.at < 5000) {
    return tabletIndexCache.html;
  }
  const p = require('path').join(__dirname, '..', 'public', 'tablet', 'index.html');
  try {
    const html = require('fs').readFileSync(p, 'utf8');
    tabletIndexCache = { html, at: now };
    return html;
  } catch (_) {
    return ''; // ещё не собран — обработается выше как 503
  }
}
"""


def main():
    # newline='' обязателен: иначе Python сам конвертирует CRLF → LF при чтении,
    # и проверка "\r\n" in src даёт False, хотя файл на диске с CRLF.
    with io.open(PATH, "r", encoding="utf-8", newline="") as f:
        src = f.read()

    # Прод-файл исторически с CRLF. Если писать LF, строки склеятся и файл
    # упадёт с «invalid character». Определяем стиль и сохраняем его.
    crlf = "\r\n" in src
    if crlf:
        src = src.replace("\r\n", "\n")
    print(f"  переводы строк: {'CRLF' if crlf else 'LF'}")

    original = src
    changed = []

    # 1. Регистрация роутеров
    if "routes/attendance" in src:
        print("  роутеры: уже есть, пропуск")
    else:
        if ROUTES_ANCHOR not in src:
            print("ОШИБКА: якорь field-pm не найден — не могу вставить роутеры")
            return 1
        src = src.replace(ROUTES_ANCHOR, ROUTES_ADD, 1)
        changed.append("роутеры attendance")

    # 2. Хелпер readTabletIndex — перед первым использованием.
    if "readTabletIndex" in src:
        print("  хелпер: уже есть, пропуск")
    else:
        # Вставляем после объявлений indexDesktop/indexMobile — это безопасная
        # точка: там же живут остальные переменные шаблонов.
        anchor = "let reactMobileHtml = '';"
        if anchor not in src:
            print("ОШИБКА: якорь reactMobileHtml не найден")
            return 1
        src = src.replace(anchor, anchor + "\n" + HELPER, 1)
        changed.append("хелпер readTabletIndex")

    # 3. SPA-fallback — сразу после блока /m/index.html.
    if "/tablet/" in src:
        print("  fallback: уже есть, пропуск")
    else:
        # Якорь: конец обработчика /m/index.html. Ищем его закрывающую скобку.
        m = re.search(
            r"(if \(url === '/m/index\.html'\) \{[\s\S]*?\n  \}\n)",
            src,
        )
        if not m:
            print("ОШИБКА: якорь /m/index.html не найден")
            return 1
        insert_at = m.end()
        src = src[:insert_at] + TABLET_BLOCK + src[insert_at:]
        changed.append("SPA-fallback /tablet/")

    if not changed:
        print("  ничего менять не нужно")
        return 0

    # Проверка синтаксиса ДО записи: битый index.js уронит прод.
    # ВАЖНО: проверять надо именно node, а не python — compile() в Python
    # компилирует Python-исходник и на любом JS-файле падает с «invalid
    # character» на декоративной линии в шапке.
    import subprocess
    import tempfile

    with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False,
                                     encoding="utf-8", newline="") as tf:
        tf.write(src.replace("\n", "\r\n") if crlf else src)
        tmp_path = tf.name

    try:
        chk = subprocess.run(["node", "--check", tmp_path],
                             capture_output=True, text=True)
        if chk.returncode != 0:
            print("ОШИБКА синтаксиса после правки:")
            print(chk.stderr[-800:])
            return 1
    finally:
        import os
        try:
            os.unlink(tmp_path)
        except OSError:
            pass

    with io.open(PATH, "w", encoding="utf-8", newline="") as f:
        f.write(src.replace("\n", "\r\n") if crlf else src)

    print("  изменено:", ", ".join(changed))
    print(f"  размер: {len(original)} → {len(src)} байт")

    # Контроль кодировки: правило D-142b. Двойная перекодировка даёт ╨/╤.
    bad = re.findall(r"[╨╤╥][\u0400-\u04FF]", src)
    if bad:
        print(f"ОШИБКА: mojibake после записи ({len(bad)} совпадений)")
        return 1
    if "\ufffd" in src:
        print("ОШИБКА: U+FFFD в файле")
        return 1
    print("  кодировка чистая")
    return 0


if __name__ == "__main__":
    sys.exit(main())
