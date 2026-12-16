"""Обновляет AudioDiagScreen: добавляет список входов и SCO."""
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

p = Path("ting-tv-rn/src/AudioDiagScreen.js")
t = p.read_text(encoding="utf-8")

# 1) импорт NativeModules уже есть, добавим AudioRoute
OLD_CONST = "const { AudioProbe } = NativeModules;"
NEW_CONST = "const { AudioProbe, AudioRoute } = NativeModules;"
if OLD_CONST in t:
    t = t.replace(OLD_CONST, NEW_CONST, 1)

# 2) прогон диагностики: сначала SCO и список устройств
OLD_RUN = """      const bySource = await AudioProbe.probeAll();"""
NEW_RUN = """      /* D-467: сначала выясняем, есть ли вообще микрофон и где он.
         На Android TV микрофона в корпусе нет — он только в Bluetooth-пульте,
         и доступен лишь в режиме SCO. Этот блок показывает:
           - список входов (getDevices INPUTS);
           - какие коммуникационные устройства видит система;
           - удалось ли поднять SCO. */
      let routeInfo = null;
      let allInfo = null;
      try {
        allInfo = await AudioRoute.listAll();
        routeInfo = await AudioRoute.enableSco();
      } catch (e) {
        console.warn('[DIAG] AudioRoute', e && e.message);
      }

      if (allInfo) {
        try {
          await apiPost(ENDPOINTS.clientLog('diag'), {
            line: `[DEV] входов=${allInfo.inputCount} builtin=${allInfo.hasBuiltinMic} mode=${allInfo.mode}`,
            identity: 'tv-audio-probe',
          });
          (allInfo.inputs || []).forEach((d) => {
            apiPost(ENDPOINTS.clientLog('diag'), {
              line: `[DEV] ${d.typeName}(${d.type}) "${d.name}" isSource=${d.isSource}`,
              identity: 'tv-audio-probe',
            }).catch(() => {});
          });
          (allInfo.communicationDevices || []).forEach((d) => {
            apiPost(ENDPOINTS.clientLog('diag'), {
              line: `[COMM] ${d.typeName}(${d.type}) "${d.name}"`,
              identity: 'tv-audio-probe',
            }).catch(() => {});
          });
        } catch (_) { /* */ }
      }

      if (routeInfo) {
        try {
          await apiPost(ENDPOINTS.clientLog('diag'), {
            line: `[SCO] routed=${routeInfo.routed} hasSco=${routeInfo.hasSco} ` +
              `device="${routeInfo.deviceName || '?'}" method=${routeInfo.method}` +
              (routeInfo.error ? ` err=${routeInfo.error}` : ''),
            identity: 'tv-audio-probe',
          });
        } catch (_) { /* */ }
      }

      const bySource = await AudioProbe.probeAll();"""
if OLD_RUN in t:
    t = t.replace(OLD_RUN, NEW_RUN, 1)

# 3) показываем SCO на экране: добавим состояние
OLD_STATE = "  const [sent, setSent] = useState(false);"
NEW_STATE = """  const [sent, setSent] = useState(false);
  const [routeInfo, setRouteInfo] = useState(null);
  const [allInfo, setAllInfo] = useState(null);"""
if OLD_STATE in t:
    t = t.replace(OLD_STATE, NEW_STATE, 1)

OLD_SET = "      setRows(srcList.concat(rateList));"
NEW_SET = """      setRows(srcList.concat(rateList));
      setRouteInfo(routeInfo);
      setAllInfo(allInfo);"""
if OLD_SET in t:
    t = t.replace(OLD_SET, NEW_SET, 1)

# 4) блок в разметке: перед списком строк
OLD_UI = """      <ScrollView style={styles.list} contentContainerStyle={styles.listInner}>"""
NEW_UI = """      {/* D-467: главное для Android TV — есть ли микрофон и где он. */}
      {allInfo ? (
        <View style={styles.routeBox}>
          <Text style={styles.routeTitle}>
            Входов: {allInfo.inputCount} · встроенный: {allInfo.hasBuiltinMic ? 'да' : 'НЕТ'}
          </Text>
          {routeInfo ? (
            <Text style={[styles.routeTitle, { color: routeInfo.routed ? COLORS.live : COLORS.danger }]}>
              SCO: {routeInfo.routed ? 'маршрут на пульт поднят' : 'не поднят'}
              {routeInfo.deviceName ? ` (${routeInfo.deviceName})` : ''}
            </Text>
          ) : null}
          {(allInfo.inputs || []).map((d) => (
            <Text key={String(d.id)} style={styles.routeRow}>
              {d.typeName} — {d.name}
            </Text>
          ))}
        </View>
      ) : null}

      <ScrollView style={styles.list} contentContainerStyle={styles.listInner}>"""
if OLD_UI in t:
    t = t.replace(OLD_UI, NEW_UI, 1)

# 5) стили
OLD_STYLES = "  ok: { color: COLORS.live, fontSize: 14, marginTop: 10 },"
NEW_STYLES = """  routeBox: {
    marginTop: 14,
    padding: 14,
    borderRadius: 12,
    backgroundColor: 'rgba(255,255,255,0.06)',
  },
  routeTitle: { color: COLORS.t1, fontSize: 15, fontWeight: '700', marginBottom: 4 },
  routeRow: { color: COLORS.t2, fontSize: 13, marginTop: 2 },
  ok: { color: COLORS.live, fontSize: 14, marginTop: 10 },"""
if OLD_STYLES in t:
    t = t.replace(OLD_STYLES, NEW_STYLES, 1)

p.write_text(t, encoding="utf-8")
print("AudioDiagScreen обновлён: [DEV] + [COMM] + [SCO]")
print("  длина файла:", len(t))
