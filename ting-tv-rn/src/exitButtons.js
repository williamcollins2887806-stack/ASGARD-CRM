import { useEffect } from 'react';
import { BackHandler } from 'react-native';

/**
 * Перехват кнопки «Назад» на пульте внутри зала.
 *
 * Требование Кости: «кнопка назад сразу закрывает приложение. Необходимо,
 * чтобы нажатие было связано с выходом из текущей конференции».
 *
 * Теперь «Назад» открывает диалог подтверждения, а не закрывает приложение.
 * Возвращаем true — это гасит системное закрытие.
 *
 * «Домой» на Android TV перехватить нельзя: это системная кнопка, она уводит
 * приложение в фон. KEEP_SCREEN_ON при этом снимается системой корректно,
 * а при возврате звонок продолжается — соединение живёт в фоне.
 *
 * @param {object} opts
 * @param {boolean} opts.enabled — активен ли зал
 * @param {(mode: 'leave'|'home') => void} opts.onRequestExit
 */
export function useExitButtons({ enabled, onRequestExit }) {
  useEffect(() => {
    if (!enabled) return undefined;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (onRequestExit) onRequestExit('leave');
      return true; /* не даём системе закрыть приложение */
    });
    return () => sub.remove();
  }, [enabled, onRequestExit]);
}
