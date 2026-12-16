import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, NativeModules, ScrollView, StyleSheet, Text, View } from 'react-native';
import { COLORS, FONT } from './theme';
import { API_BASE, ENDPOINTS, apiPost } from './api';

/**
 * D-457: экран диагностики микрофона на телевизоре.
 *
 * Зачем: мы перебрали четыре AudioSource (VOICE_COMMUNICATION, MIC,
 * VOICE_RECOGNITION, DEFAULT) — каждый раз трек создавался и сразу глушился,
 * а причину из JS не видно. Нативные println в React Native в JS не попадают,
 * adb на телевизоре включать неудобно.
 *
 * Этот экран открывает AudioRecord напрямую для КАЖДОГО источника, читает
 * реальные сэмплы и считает пиковую амплитуду. Результат:
 *   - показывается на экране (видно сразу, без компьютера);
 *   - уходит на сервер в journald (вижу я).
 *
 * Запускать пультом: кнопка «Проверить микрофон».
 */
const { AudioProbe, AudioRoute } = NativeModules;

export default function AudioDiagScreen({ onBack }) {
  const [running, setRunning] = useState(false);
  const [rows, setRows] = useState([]);
  const [info, setInfo] = useState(null);
  const [sent, setSent] = useState(false);
  const [routeInfo, setRouteInfo] = useState(null);
  const [allInfo, setAllInfo] = useState(null);
  const [perInput, setPerInput] = useState([]);
  const [boundInfo, setBoundInfo] = useState(null);
  const started = useRef(false);

  const run = useCallback(async () => {
    if (!AudioProbe) {
      setRows([{ name: 'AudioProbe', error: 'нативный модуль не подключён' }]);
      return;
    }
    setRunning(true);
    setRows([]);
    setSent(false);

    try {
      const dev = await AudioProbe.info().catch(() => null);
      setInfo(dev);

      /* D-458: два прогона.
         Первый — по источникам (быстро, уже показал, что они открываются).
         Второй — по ЧАСТОТАМ: диагностика шла на 16 кГц, а WebRTC просит
         48 кГц. Если 48 кГц не поддержан, AudioRecord в звонке не стартует,
         хотя наш тест «работает». */
      /* D-467: сначала выясняем, есть ли вообще микрофон и где он.
         На Android TV микрофона в корпусе нет — он только в Bluetooth-пульте,
         и доступен лишь в режиме SCO. Этот блок показывает:
           - список входов (getDevices INPUTS);
           - какие коммуникационные устройства видит система;
           - удалось ли поднять SCO. */
      let routeInfo = null;
      let allInfo = null;
      let boundInfo = null;
      try {
        allInfo = await AudioRoute.listAll();
        /* D-478: привязка к ADM — тот же путь, что в звонке. */
        if (AudioRoute.bindBestInput) {
          boundInfo = await AudioRoute.bindBestInput(true);
          setBoundInfo(boundInfo);
          await apiPost(ENDPOINTS.clientLog('diag'), {
            line: `[BIND] ok=${boundInfo.ok} bound=${boundInfo.bound} ` +
              `type=${boundInfo.typeName} peak=${boundInfo.peak} ` +
              `method=${boundInfo.method || '?'} usb=${boundInfo.isUsb} ` +
              `uspOk=${boundInfo.usbUserspaceOk} uspPeak=${boundInfo.usbUserspacePeak} ` +
              `v=${boundInfo.versionName || allInfo.versionName || '?'}` +
              (boundInfo.error ? ` err=${boundInfo.error}` : '') +
              (boundInfo.usbUserspaceError ? ` uspErr=${boundInfo.usbUserspaceError}` : ''),
            identity: 'tv-audio-probe',
          }).catch(() => {});
        }
        routeInfo = {
          found: !!(allInfo && allInfo.hasUsb),
          routed: !!(boundInfo && boundInfo.isUsb && boundInfo.bound),
          deviceName: boundInfo && boundInfo.isUsb ? boundInfo.name : null,
          method: boundInfo ? 'ADM.setPreferredInputDevice' : 'none',
          available: (allInfo && allInfo.inputs || []).map((d) => d.typeName).join(', '),
        };

        /* D-478: userspace UAC — основной путь спикерфона на TCL. */
        if (AudioRoute.startUsbUserspace) {
          const us = await AudioRoute.startUsbUserspace();
          await apiPost(ENDPOINTS.clientLog('diag'), {
            line: `[USB-USERSPACE] ok=${us.ok} running=${us.running} ` +
              `peak=${us.peak} bytes=${us.bytes} ` +
              `iface=${us.iface} ep=${us.ep} pkt=${us.maxPacket} ` +
              `proc=${us.processorAttached} native=${us.nativeLoaded} ` +
              `dev=${us.device || '?'} err=${us.error || '-'}`,
            identity: 'tv-audio-probe',
          }).catch(() => {});
          if (us.ok || us.running) {
            routeInfo = {
              found: true,
              routed: !!us.processorAttached,
              deviceName: us.device || null,
              method: 'usb_userspace',
              available: routeInfo.available,
            };
          }
        }

        /* Legacy: попытка publish в AudioPolicy (на TCL обычно fail). */
        if (AudioRoute.forceUsbInput) {
          const forced = await AudioRoute.forceUsbInput();
          await apiPost(ENDPOINTS.clientLog('diag'), {
            line: `[USB-FORCE] ok=${forced.ok} found=${forced.found} ` +
              `host=${forced.usbHost || '?'} peak=${forced.peak} ` +
              `pub=${String(forced.publish || '').slice(0, 80)} ` +
              `err=${forced.error || '-'}`,
            identity: 'tv-audio-probe',
          }).catch(() => {});
          if (forced.found && forced.ok) {
            routeInfo = {
              found: true,
              routed: !!forced.bound,
              deviceName: forced.name || null,
              method: 'forceUsbInput',
              available: routeInfo.available,
            };
          }
        }
      } catch (e) {
        console.warn('[DIAG] AudioRoute', e && e.message);
      }

      if (allInfo) {
        try {
          await apiPost(ENDPOINTS.clientLog('diag'), {
            line: `[DEV] входов=${allInfo.inputCount} usb=${allInfo.hasUsb} ` +
              `usbHost=${allInfo.usbHostPresent} builtin=${allInfo.hasBuiltinMic} ` +
              `mode=${allInfo.mode} hint=${allInfo.hint || '-'}`,
            identity: 'tv-audio-probe',
          });
          (allInfo.usbHostAudio || []).forEach((name) => {
            apiPost(ENDPOINTS.clientLog('diag'), {
              line: `[USB-HOST] ${name}`,
              identity: 'tv-audio-probe',
            }).catch(() => {});
          });
          (allInfo.inputs || []).forEach((d) => {
            apiPost(ENDPOINTS.clientLog('diag'), {
              line: `[DEV] ${d.typeName}(${d.type}) "${d.name}" src=${d.isSource} usb=${d.isUsb}`,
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
            line: `[USB] found=${routeInfo.found} routed=${routeInfo.routed} ` +
              `device="${routeInfo.deviceName || '?'}" method=${routeInfo.method}` +
              (routeInfo.available ? ` available=${routeInfo.available}` : '') +
              (routeInfo.error ? ` err=${routeInfo.error}` : ''),
            identity: 'tv-audio-probe',
          });
        } catch (_) { /* */ }
      }

      /* D-468: главный замер — уровень с КАЖДОГО входа по отдельности.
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

      const bySource = await AudioProbe.probeAll();
      const srcList = [];
      for (let i = 0; i < bySource.length; i += 1) srcList.push(bySource[i]);

      const byRate = await AudioProbe.probeRates();
      const rateList = [];
      for (let i = 0; i < byRate.length; i += 1) rateList.push(byRate[i]);

      setRows(srcList.concat(rateList));
      setRouteInfo(routeInfo);
      setAllInfo(allInfo);
      setRunning(false);

      /* Отправляем на сервер: каждая строка отдельным сообщением, чтобы
         в journald было видно построчно и не упираться в лимит 500 символов. */
      const head = dev
        ? `[DIAG] ${dev.manufacturer} ${dev.model} Android ${dev.android} rate=${dev.sampleRate}`
        : '[DIAG] устройство неизвестно';
      try { await apiPost(ENDPOINTS.clientLog('diag'), { line: head, identity: 'tv-audio-probe' }); } catch (_) { /* */ }

      for (const r of srcList) {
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
      }
      setSent(true);
    } catch (e) {
      setRows([{ name: 'ошибка', error: String(e && e.message ? e.message : e) }]);
      setRunning(false);
      try {
        await apiPost(ENDPOINTS.clientLog('diag'), {
          line: '[DIAG] FAIL ' + String(e && e.message ? e.message : e),
          identity: 'tv-audio-probe',
        });
      } catch (_) { /* */ }
    }
  }, []);

  /* Запускаем автоматически при открытии: меньше действий пультом. */
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    run();
  }, [run]);

  const verdict = (r) => {
    if (r.error) return 'ОШИБКА';
    if (!r.opened) return 'не открылся';
    if (!r.recording) return 'не стартовал';
    if (r.peak === 0) return 'ТИШИНА';
    if (r.peak < 200) return 'очень тихо';
    return 'ЗВУК ЕСТЬ';
  };

  const colorOf = (r) => {
    if (r.error || !r.opened || !r.recording) return COLORS.danger;
    if (r.peak === 0) return '#E8A33D';
    return COLORS.live;
  };

  return (
    <View style={styles.fill}>
      <Text style={styles.title}>Диагностика микрофона</Text>
      {info ? (
        <Text style={styles.sub}>
          {info.manufacturer} {info.model} · Android {info.android}
        </Text>
      ) : null}

      {running ? (
        <View style={styles.busy}>
          <ActivityIndicator size="large" color={COLORS.gold} />
          <Text style={styles.busyText}>Проверяю источники…</Text>
        </View>
      ) : null}

      {/* D-467: главное для Android TV — есть ли микрофон и где он. */}
      {allInfo ? (
        <View style={styles.routeBox}>
          <Text style={styles.routeTitle}>
            Входов: {allInfo.inputCount} · USB: {allInfo.hasUsb ? 'ЕСТЬ' : 'НЕТ'} · встроенный: {allInfo.hasBuiltinMic ? 'да' : 'нет'}
          </Text>
          {boundInfo ? (
            <Text style={[styles.routeTitle, {
              color: (boundInfo.bound && boundInfo.peak >= 200) ? COLORS.live : COLORS.danger,
            }]}>
              Привязан: {boundInfo.typeName || '?'} · peak={boundInfo.peak ?? '—'}
              {boundInfo.versionName ? ` · v${boundInfo.versionName}` : ''}
              {boundInfo.bound ? '' : ' · НЕ привязан'}
            </Text>
          ) : null}
          {routeInfo ? (
            <Text style={[styles.routeTitle, { color: routeInfo.routed ? COLORS.live : COLORS.danger }]}>
              USB: {routeInfo.routed ? 'маршрут поднят' : 'не поднят'}
              {routeInfo.deviceName ? ` (${routeInfo.deviceName})` : ''}
            </Text>
          ) : null}
          {(allInfo.inputs || []).map((d) => (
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
          ))}
        </View>
      ) : null}

      <ScrollView style={styles.list} contentContainerStyle={styles.listInner}>
        {rows.map((r) => (
          <View key={String(r.source || r.name) + String(r.rate || "")} style={styles.row}>
            <Text style={styles.src}>
              {r.rate ? `${r.name} @ ${r.rate} Гц` : r.name}
            </Text>
            <Text style={[styles.verdict, { color: colorOf(r) }]}>{verdict(r)}</Text>
            <Text style={styles.detail}>
              peak={r.peak ?? '—'} samples={r.samples ?? '—'}
              {r.error ? ` · ${r.error}` : ''}
            </Text>
          </View>
        ))}
      </ScrollView>

      {sent ? <Text style={styles.ok}>Результат отправлен на сервер</Text> : null}

      {/* 2.13: взять микрофон КАМЕРЫ (vid 11902) тем же userspace-путём. */}
      {AudioRoute && AudioRoute.startUsbUserspacePref ? (
        <Text
          style={styles.hint}
          onPress={async () => {
            try {
              const list = await AudioRoute.listUsbAudioDevices();
              await apiPost(ENDPOINTS.clientLog('diag'), {
                line: `[USB-LIST] ${JSON.stringify(list)}`,
                identity: 'tv-audio-probe',
              }).catch(() => {});
              const cam = (list || []).find((s) => String(s).includes('vid=11902'))
                || (list || []).find((s) => !String(s).includes('vid=6975'));
              const vid = cam ? Number((String(cam).match(/vid=(\d+)/) || [])[1]) : 11902;
              const us = await AudioRoute.startUsbUserspacePref(Number(vid) || 11902, -1);
              setRouteInfo((prev) => ({
                found: true,
                routed: !!us.processorAttached,
                deviceName: us.device || null,
                method: 'usb_userspace_cam',
                available: prev ? prev.available : '',
              }));
              await apiPost(ENDPOINTS.clientLog('diag'), {
                line: `[USB-CAM] want=${vid} ok=${us.ok} running=${us.running} ` +
                  `peak=${us.peak} pkt=${us.maxPacket} iface=${us.iface} ` +
                  `dev=${us.device || '?'} err=${us.error || '-'}`,
                identity: 'tv-audio-probe',
              }).catch(() => {});
            } catch (e) {
              console.warn('[DIAG] cam mic', e && e.message);
            }
          }}
        >
          Взять микрофон камеры (vid 11902)
        </Text>
      ) : null}

      <Text style={styles.hint} onPress={onBack}>Назад</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1, backgroundColor: COLORS.bg0, padding: 40 },
  title: { color: COLORS.t1, fontSize: 30, fontWeight: '800' },
  sub: { color: COLORS.t2, fontSize: 15, marginTop: 6 },
  busy: { marginTop: 24, alignItems: 'center', gap: 12 },
  busyText: { color: COLORS.gold, fontSize: 16 },
  list: { marginTop: 18, flex: 1 },
  listInner: { gap: 10, paddingBottom: 20 },
  row: {
    backgroundColor: 'rgba(255,255,255,0.05)',
    borderRadius: 12,
    paddingHorizontal: 18,
    paddingVertical: 12,
  },
  src: { color: COLORS.t1, fontSize: 17, fontWeight: '700' },
  verdict: { fontSize: 15, fontWeight: '800', marginTop: 4 },
  detail: { color: COLORS.t3, fontSize: 13, marginTop: 4 },
  routeBox: {
    marginTop: 14,
    padding: 14,
    borderRadius: 12,
    backgroundColor: 'rgba(255,255,255,0.06)',
  },
  routeTitle: { color: COLORS.t1, fontSize: 15, fontWeight: '700', marginBottom: 4 },
  routeRow: { color: COLORS.t2, fontSize: 13, marginTop: 2 },
  ok: { color: COLORS.live, fontSize: 14, marginTop: 10 },
  hint: { color: COLORS.gold, fontSize: 15, fontWeight: '700', marginTop: 14 },
});
