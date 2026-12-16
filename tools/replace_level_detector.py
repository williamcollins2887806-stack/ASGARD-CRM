"""Замена детектора уровня: WebAudio недоступен в React Native.

Логи: «[TingTV] уровень: нет AudioContext» — в RN нет AudioContext, поэтому
детектор не мог работать в принципе.

Новая проверка надёжнее и проще: следим за РЕАЛЬНЫМ состоянием публикации
микрофона. WebRTC выставляет трек в muted:true, если захват не даёт данных,
поэтому этот флаг — прямой индикатор.
"""
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

SRC = Path("ting-tv-rn/src/MeetingScreen.js")

NEW = """  /* D-452: проверка РЕАЛЬНОГО состояния захвата.
     WebAudio (AudioContext) в React Native НЕТ — прошлый детектор не мог
     работать: в логах «уровень: нет AudioContext». Заменён на прямой
     контроль публикации: WebRTC сам выставляет track.muted = true, когда
     AudioRecord не отдаёт данные, поэтому этот флаг — честный индикатор.

     Логика: ждём появления трека, затем раз в секунду читаем состояние.
     Если muted или enabled:false держится 5 замеров подряд — пишем в лог,
     что захват пустой (значит остаётся только менять источник/прошивку).
     Когда состояние здоровое — фиксируем это один раз. */
  useEffect(() => {
    if (!localParticipant) return undefined;
    let stopped = false;
    let timer = null;
    let dead = 0;
    let reported = false;

    const tick = () => {
      if (stopped) return;
      try {
        const pubs = Array.from(localParticipant.audioTrackPublications.values());
        const micPub = pubs.find((p) => p && p.source === Track.Source.Microphone);
        if (!micPub) {
          dead += 1;
          if (dead === 5) console.warn('[TingTV] mic: публикации нет 5 замеров');
          return;
        }
        const track = micPub.track;
        const mt = track && track.mediaStreamTrack;
        const muted = micPub.isMuted === true || (track && track.isMuted === true);
        const enabled = mt ? mt.enabled !== false : false;
        const state = mt ? mt.readyState : 'none';

        if (muted || !enabled || state === 'ended') {
          dead += 1;
          if (dead === 5) {
            console.warn('[TingTV] mic: захват ПУСТОЙ 5 замеров подряд',
              JSON.stringify({ muted, enabled, readyState: state }));
          }
        } else {
          if (!reported) {
            reported = true;
            console.info('[TingTV] mic: захват живой',
              JSON.stringify({ muted, enabled, readyState: state }));
          }
          dead = 0;
        }
      } catch (_) { /* */ }
    };

    timer = setInterval(tick, 1000);
    setTimeout(tick, 1200);

    return () => {
      stopped = true;
      if (timer) clearInterval(timer);
    };
  }, [localParticipant]);

"""

path = SRC
text = path.read_text(encoding="utf-8")

start = text.find("  /* D-443: проверка РЕАЛЬНОГО сигнала с микрофона.")
end = text.find("  const remoteCount = Math.max(0, tiles.length - 1);")

if start < 0 or end < 0:
    print("ПРОВАЛ: не нашёл границы блока детектора")
    sys.exit(1)

text = text[:start] + NEW + text[end:]
path.write_text(text, encoding="utf-8")
print("детектор заменён на контроль публикации")
print("новый блок:", len(NEW), "символов")
