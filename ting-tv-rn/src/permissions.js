/**
 * Разрешения Android в рантайме.
 *
 * D-405: в AndroidManifest.xml камера и микрофон объявлены, но с Android 6
 * (API 23) этого мало: опасные разрешения нужно запрашивать в рантайме.
 * Раньше запроса не было вообще — приложение открывалось молча, без диалогов,
 * а LiveKit при публикации получал пустой поток. На телеке это выглядело как
 * «камера/микрофон не работают», хотя причина — невыданное разрешение.
 *
 * На Android TV диалог показывается тем же механизмом; пультом выбирается
 * «Разрешить».
 */
import { PermissionsAndroid, Platform } from 'react-native';

export const MEDIA_PERMISSIONS = [
  PermissionsAndroid.PERMISSIONS.CAMERA,
  PermissionsAndroid.PERMISSIONS.RECORD_AUDIO,
];

/**
 * D-467: BLUETOOTH_CONNECT нужен, чтобы говорить с микрофоном пульта.
 *
 * На Android TV микрофона в корпусе нет — он только в пульте, и это
 * Bluetooth-устройство. Микрофон доступен лишь в режиме SCO, а для любого
 * обращения к BT-устройству на Android 12+ требуется BLUETOOTH_CONNECT.
 * Без него система отдаёт тишину, хотя AudioRecord формально открыт.
 *
 * На Android 11 и ниже константы нет — там разрешение выдаётся при установке.
 */
export const BT_PERMISSIONS = Platform.OS === 'android' && Platform.Version >= 31
  ? [PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT]
  : [];

/**
 * Запросить камеру и микрофон.
 * @returns {Promise<{camera: boolean, mic: boolean, bluetooth: boolean}>}
 */
export async function ensureMediaPermissions() {
  const denied = { camera: false, mic: false, bluetooth: false };
  if (Platform.OS !== 'android') {
    /* iOS запрашивает сам при первом обращении к устройству. */
    return { camera: true, mic: true, bluetooth: true };
  }

  try {
    /* Уже выданы — диалог не показываем повторно. */
    const hasCam = await PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.CAMERA);
    const hasMic = await PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO);
    let hasBt = true;
    if (BT_PERMISSIONS.length) {
      try {
        hasBt = await PermissionsAndroid.check(BT_PERMISSIONS[0]);
      } catch (_) {
        hasBt = false;
      }
    }
    if (hasCam && hasMic && hasBt) {
      return { camera: true, mic: true, bluetooth: true };
    }

    /* D-467: Bluetooth спрашиваем отдельно и не валим весь запрос, если его
       нет: на части ТВ микрофон встроенный, и BT не нужен. */
    const result = await PermissionsAndroid.requestMultiple(MEDIA_PERMISSIONS);
    let btGranted = true;
    if (BT_PERMISSIONS.length) {
      try {
        const btResult = await PermissionsAndroid.requestMultiple(BT_PERMISSIONS);
        btGranted = btResult[BT_PERMISSIONS[0]] === PermissionsAndroid.RESULTS.GRANTED;
        console.info('[TingTV] BLUETOOTH_CONNECT:', btGranted ? 'выдан' : 'отклонён');
      } catch (e) {
        btGranted = false;
        console.warn('[TingTV] BLUETOOTH_CONNECT', e && e.message);
      }
    }

    return {
      camera: result[PermissionsAndroid.PERMISSIONS.CAMERA] === PermissionsAndroid.RESULTS.GRANTED,
      mic: result[PermissionsAndroid.PERMISSIONS.RECORD_AUDIO] === PermissionsAndroid.RESULTS.GRANTED,
      bluetooth: btGranted,
    };
  } catch (e) {
    /* Не роняем приложение: без разрешений зал откроется только со звуком
       или вовсе без медиа — но человек увидит причину на экране ошибки. */
    console.warn('[TingTV] permissions', e && e.message);
    return denied;
  }
}

/** Человеческое объяснение, чего не хватает. */
export function permissionHint(granted) {
  const miss = [];
  if (!granted.camera) miss.push('камера');
  if (!granted.mic) miss.push('микрофон');
  if (granted.bluetooth === false) miss.push('Bluetooth (микрофон пульта)');
  if (!miss.length) return '';
  return 'Нет доступа: ' + miss.join(', ') +
    '. Настройки телевизора → Приложения → Тинг Зал → Разрешения.';
}
