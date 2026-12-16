"""Обновляет AudioDiagScreen под USB-микрофон (D-468)."""
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

p = Path("ting-tv-rn/src/AudioDiagScreen.js")
t = p.read_text(encoding="utf-8")

# 1) SCO -> USB
t = t.replace("routeInfo = await AudioRoute.enableSco();",
              "routeInfo = await AudioRoute.selectUsb();")

# 2) Тексты логов
t = t.replace(
    '''            line: `[DEV] входов=${allInfo.inputCount} builtin=${allInfo.hasBuiltinMic} mode=${allInfo.mode}`,''',
    '''            line: `[DEV] входов=${allInfo.inputCount} usb=${allInfo.hasUsb} builtin=${allInfo.hasBuiltinMic} mode=${allInfo.mode}`,''')
t = t.replace(
    '''              line: `[DEV] ${d.typeName}(${d.type}) "${d.name}" isSource=${d.isSource}`,''',
    '''              line: `[DEV] ${d.typeName}(${d.type}) "${d.name}" src=${d.isSource} usb=${d.isUsb}`,''')
t = t.replace(
    '''            line: `[SCO] routed=${routeInfo.routed} hasSco=${routeInfo.hasSco} ` +
              `device="${routeInfo.deviceName || '?'}" method=${routeInfo.method}` +
              (routeInfo.error ? ` err=${routeInfo.error}` : ''),''',
    '''            line: `[USB] found=${routeInfo.found} routed=${routeInfo.routed} ` +
              `device="${routeInfo.deviceName || '?'}" method=${routeInfo.method}` +
              (routeInfo.available ? ` available=${routeInfo.available}` : '') +
              (routeInfo.error ? ` err=${routeInfo.error}` : ''),''')

# 3) Прогон probeInput по каждому входу — ключевая проверка
OLD_PROBE = "      const bySource = await AudioProbe.probeAll();"
NEW_PROBE = """      /* D-468: главный замер — уровень с КАЖДОГО входа по отдельности.
         Если USB-вход даёт peak 1000+ при речи, а встроенный 20–40, значит
         проблема была в выборе устройства, и её решает setPreferredDevice. */
      const perInput = [];
      if (allInfo && Array.isArray(allInfo.inputs)) {
        for (const d of allInfo.inputs) {
          try {
            const r = await AudioRoute.probeInput(d.id);
            perInput.push({ ...r, id: d.id, typeName: d.typeName });
            apiPost(ENDPOINTS.clientLog('diag'), {
              line: `[IN] ${r.typeName || d.typeName} "${r.name || d.name}" ` +
                `ok=${r.ok} preferred=${r.preferred} peak=${r.peak} ` +
                `routed=${r.routedType || '?'} samples=${r.samples}` +
                (r.error ? ` err=${r.error}` : ''),
              identity: 'tv-audio-probe',
            }).catch(() => {});
          } catch (e) {
            console.warn('[DIAG] probeInput', d.typeName, e && e.message);
          }
        }
      }
      setPerInput(perInput);

      const bySource = await AudioProbe.probeAll();"""
if OLD_PROBE in t:
    t = t.replace(OLD_PROBE, NEW_PROBE, 1)

# 4) состояние
t = t.replace("  const [allInfo, setAllInfo] = useState(null);",
              "  const [allInfo, setAllInfo] = useState(null);\n  const [perInput, setPerInput] = useState([]);")

# 5) UI: заголовок и список замеров
t = t.replace(
    """            Входов: {allInfo.inputCount} · встроенный: {allInfo.hasBuiltinMic ? 'да' : 'НЕТ'}""",
    """            Входов: {allInfo.inputCount} · USB: {allInfo.hasUsb ? 'ЕСТЬ' : 'НЕТ'} · встроенный: {allInfo.hasBuiltinMic ? 'да' : 'нет'}""")

t = t.replace(
    """              SCO: {routeInfo.routed ? 'маршрут на пульт поднят' : 'не поднят'}""",
    """              USB: {routeInfo.routed ? 'маршрут поднят' : 'не поднят'}""")

# 6) строки замеров по входам — после списка входов
t = t.replace(
    """          {(allInfo.inputs || []).map((d) => (
            <Text key={String(d.id)} style={styles.routeRow}>
              {d.typeName} — {d.name}
            </Text>
          ))}""",
    """          {(allInfo.inputs || []).map((d) => (
            <Text key={String(d.id)} style={styles.routeRow}>
              {d.typeName} — {d.name}
            </Text>
          ))}
          {perInput.map((r) => (
            <Text
              key={'probe' + String(r.id)}
              style={[styles.routeRow, {
                color: (r.peak > 500) ? COLORS.live : COLORS.danger,
                fontWeight: '700',
              }]}
            >
              замер {r.typeName}: peak={r.peak} {(r.peak > 500) ? 'ЗВУК' : 'тишина'}
            </Text>
          ))}""")

p.write_text(t, encoding="utf-8")
print("AudioDiagScreen обновлён под USB-микрофон")
print("  probeInput:", "есть" if "probeInput" in t else "НЕТ")
print("  selectUsb:", "есть" if "selectUsb" in t else "НЕТ")
print("  perInput:", "есть" if "perInput" in t else "НЕТ")
