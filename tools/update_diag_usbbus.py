"""Диагностика: выводит USB-шину и все аудиоустройства (D-471)."""
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

p = Path("ting-tv-rn/src/AudioDiagScreen.js")
t = p.read_text(encoding="utf-8")

OLD = """          (allInfo.communicationDevices || []).forEach((d) => {"""
NEW = """          /* D-471: все аудиоустройства и USB-шина — чтобы отличить
             «камера не подключена» от «подключена, но без аудио». */
          (allInfo.allAudioDevices || []).forEach((d) => {
            apiPost(ENDPOINTS.clientLog('diag'), {
              line: `[ALL] ${d.typeName}(${d.type}) "${d.name}" src=${d.isSource} sink=${d.isSink}`,
              identity: 'tv-audio-probe',
            }).catch(() => {});
          });
          (allInfo.usbDevices || []).forEach((u) => {
            apiPost(ENDPOINTS.clientLog('diag'), {
              line: `[USB-BUS] vid=0x${Number(u.vid).toString(16)} pid=0x${Number(u.pid).toString(16)} ` +
                `class=${u.deviceClass} "${u.productName}" / "${u.manufacturerName}"`,
              identity: 'tv-audio-probe',
            }).catch(() => {});
          });

          (allInfo.communicationDevices || []).forEach((d) => {"""
if OLD in t:
    t = t.replace(OLD, NEW, 1)

# Показать на экране
OLD_UI = """          {(allInfo.inputs || []).map((d) => ("""
NEW_UI = """          <Text style={styles.routeRow}>
            USB-шина: {allInfo.usbDeviceCount || 0} устройств
            {(allInfo.usbDevices || []).length
              ? ' — ' + allInfo.usbDevices.map((u) => u.productName).join(', ')
              : ''}
          </Text>
          {(allInfo.inputs || []).map((d) => ("""
if OLD_UI in t:
    t = t.replace(OLD_UI, NEW_UI, 1)

p.write_text(t, encoding="utf-8")
print("диагностика дополнена: [ALL] + [USB-BUS] + строка USB-шины на экране")
print("  ALL:", "есть" if "[ALL]" in t else "НЕТ")
print("  USB-BUS:", "есть" if "[USB-BUS]" in t else "НЕТ")
