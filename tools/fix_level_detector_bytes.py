"""Патч: нативные логи AudioRecord через JS-console, а не println.

Проблема: прошлый патч писал ошибки AudioRecord через println/[TingAudio],
но remoteLog перехватывает ТОЛЬКО console.info/warn/error из JS. Нативные
println в React Native уходят в logcat, а не в JS — поэтому в journald
на проде 0 строк AudioRecord, хотя колбэки скомпилированы.

Решение: сообщать об ошибках через emit-событие нативного модуля, которое
JS слушает, ИЛИ проще — печатать в logcat с уникальным префиксом и читать
его через adb. Но adb недоступен.

Надёжный путь без adb: собрать диагностику в JS — проверить, отдаёт ли
AudioRecord данные, через счётчик байт исходящего аудио (WebRTC stats).
Если за 5 секунд bytesSent не вырос — захват пустой.
"""
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

SRC = Path("ting-tv-rn/src/MeetingScreen.js")
text = SRC.read_text(encoding="utf-8")

# Найдём блок детектора и заменим на проверку роста bytesSent
OLD_MARK = "  /* D-452: проверка РЕАЛЬНОГО состояния захвата."
start = text.find(OLD_MARK)
end = text.find("  const remoteCount = Math.max(0, tiles.length - 1);")

if start < 0 or end < 0:
    print("ПРОВАЛ: не нашёл границы детектора")
    sys.exit(1)

NEW = '''  /* D-454: проверка РЕАЛЬНОГО АУДИОПОТОКА по счётчику байт.
     Прошлый детектор смотрел флаги публикации (muted/enabled/readyState) —
     они говорили «захват живой», а звука не было. Эти флаги отражают только
     факт создания трека, а не наличие данных.
     Нативные println из AudioRecord в JS не попадают (remoteLog перехватывает
     лишь console.*), поэтому единственный надёжный индикатор из JS —
     исходящие байты WebRTC. Если аудио идёт, bytesSent растёт каждый тик.
     Сравниваем два замера с интервалом 3 с: рост < 2 КБ значит тишина
     (звук при 128 кбит/с даёт ~48 КБ за 3 с). */
  useEffect(() => {
    if (!localParticipant) return undefined;
    let stopped = false;
    let timer = null;
    let prevSent = null;
    let silentTicks = 0;

    const sample = () => {
      if (stopped) return;
      try {
        const pubs = Array.from(localParticipant.audioTrackPublications.values());
        const micPub = pubs.find((p) => p && p.source === Track.Source.Microphone);
        if (!micPub || !micPub.track) return;

        /* Статистика по локальному аудиотреку: getStats() у публикации. */
        const sender = micPub.track.sender;
        if (!sender || typeof sender.getStats !== 'function') return;

        sender.getStats().then((report) => {
          if (stopped) return;
          let sent = 0;
          report.forEach((s) => {
            if (s.type === 'outbound-rtp' && s.kind === 'audio') {
              sent = s.bytesSent || 0;
            }
          });
          if (!sent) return;

          if (prevSent === null) {
            prevSent = sent;
            return;
          }
          const delta = sent - prevSent;
          prevSent = sent;

          if (delta < 2048) {
            silentTicks += 1;
            if (silentTicks === 2) {
              console.warn('[TingTV] mic: НЕТ ЗВУКА — bytesSent не растёт',
                JSON.stringify({ delta, total: sent }));
            }
          } else {
            if (silentTicks >= 2 || silentTicks === 0) {
              console.info('[TingTV] mic: звук идёт',
                JSON.stringify({ delta, total: sent }));
            }
            silentTicks = 0;
          }
        }).catch(() => {});
      } catch (_) { /* */ }
    };

    timer = setInterval(sample, 3000);

    return () => {
      stopped = true;
      if (timer) clearInterval(timer);
    };
  }, [localParticipant]);

'''

text = text[:start] + NEW + text[end:]
SRC.write_text(text, encoding="utf-8")
print("детектор заменён: теперь по bytesSent WebRTC")
print("размер блока:", len(NEW))
