"""Обновляет AudioDiagScreen: добавляет прогон по частотам дискретизации."""
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

p = Path("ting-tv-rn/src/AudioDiagScreen.js")
t = p.read_text(encoding="utf-8")

OLD = """      const result = await AudioProbe.probeAll();

      /* result — массив ReadableArray → обычный JS-массив объектов */
      const list = [];
      for (let i = 0; i < result.length; i += 1) {
        list.push(result[i]);
      }
      setRows(list);
      setRunning(false);"""

NEW = """      /* D-458: два прогона.
         Первый — по источникам (быстро, уже показал, что они открываются).
         Второй — по ЧАСТОТАМ: диагностика шла на 16 кГц, а WebRTC просит
         48 кГц. Если 48 кГц не поддержан, AudioRecord в звонке не стартует,
         хотя наш тест «работает». */
      const bySource = await AudioProbe.probeAll();
      const srcList = [];
      for (let i = 0; i < bySource.length; i += 1) srcList.push(bySource[i]);

      const byRate = await AudioProbe.probeRates();
      const rateList = [];
      for (let i = 0; i < byRate.length; i += 1) rateList.push(byRate[i]);

      setRows(srcList.concat(rateList));
      setRunning(false);"""
if OLD not in t:
    print("ПРОВАЛ: не нашёл блок probeAll")
    sys.exit(1)
t = t.replace(OLD, NEW, 1)

OLD2 = """      for (const r of list) {
        const parts = [
          `[DIAG] src=${r.name}(${r.source})`,
          `opened=${r.opened}`,
          `rec=${r.recording}`,
          `peak=${r.peak}`,
          `samples=${r.samples}`,
        ];
        if (r.readErrors) parts.push(`readErr=${r.readErrors}`);
        if (r.error) parts.push(`err=${r.error}`);
        try {
          await apiPost(ENDPOINTS.clientLog('diag'), {
            line: parts.join(' '),
            identity: 'tv-audio-probe',
          });
        } catch (_) { /* */ }
      }"""

NEW2 = """      for (const r of srcList) {
        const parts = [
          `[DIAG] src=${r.name}(${r.source})`,
          `opened=${r.opened}`,
          `rec=${r.recording}`,
          `peak=${r.peak}`,
          `samples=${r.samples}`,
        ];
        if (r.readErrors) parts.push(`readErr=${r.readErrors}`);
        if (r.error) parts.push(`err=${r.error}`);
        try {
          await apiPost(ENDPOINTS.clientLog('diag'), {
            line: parts.join(' '),
            identity: 'tv-audio-probe',
          });
        } catch (_) { /* */ }
      }

      /* Отдельная серия по частотам — ключевая для D-458. */
      for (const r of rateList) {
        const parts = [
          `[RATE] ${r.name}@${r.rate}`,
          `minBuf=${r.minBuf}`,
          `opened=${r.opened}`,
          `rec=${r.recording}`,
          `peak=${r.peak}`,
          `samples=${r.samples}`,
          `nonzero=${r.nonzero}`,
        ];
        if (r.error) parts.push(`err=${r.error}`);
        try {
          await apiPost(ENDPOINTS.clientLog('diag'), {
            line: parts.join(' '),
            identity: 'tv-audio-probe',
          });
        } catch (_) { /* */ }
      }"""
if OLD2 not in t:
    print("ПРОВАЛ: не нашёл блок отправки")
    sys.exit(1)
t = t.replace(OLD2, NEW2, 1)

# Показываем частоту в строке таблицы
OLD3 = """            <Text style={styles.src}>{r.name}</Text>"""
NEW3 = """            <Text style={styles.src}>
              {r.rate ? `${r.name} @ ${r.rate} Гц` : r.name}
            </Text>"""
if OLD3 in t:
    t = t.replace(OLD3, NEW3, 1)

# Ключ строки должен учитывать частоту
t = t.replace(
    'key={String(r.source || r.name)}',
    'key={String(r.source || r.name) + String(r.rate || "")}',
)

p.write_text(t, encoding="utf-8")
print("AudioDiagScreen обновлён: прогон по частотам + вывод")
