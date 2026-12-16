import type { CapacitorConfig } from '@capacitor/cli';

/**
 * Планшет мастера — нативное приложение.
 *
 * КРИТИЧНО: НЕТ `server.url`.
 *
 * В `capacitor.config.ts` и `capacitor-field.config.ts` проекта стоит
 * `server.url: 'https://asgard-crm.ru/...'` — это значит, что код грузится
 * С СЕРВЕРА. Без сети такое приложение не запускается вообще.
 *
 * Планшету офлайн обязателен (раздел 19 архитектуры), поэтому здесь только
 * `webDir`. Весь код и модели лежат внутри APK, и приложение стартует
 * в авиарежиме.
 */
const config: CapacitorConfig = {
  appId: 'com.asgard.tablet',
  appName: 'ASGARD Мастер',
  webDir: 'dist',
  bundledWebRuntime: false,

  // Намеренно отсутствует: см. комментарий выше.
  // server: { url: ... } — НЕ ДОБАВЛЯТЬ.

  android: {
    allowMixedContent: false,
    captureInput: true,
    // Для отладки на объекте включается отдельно, в релизе выключено.
    webContentsDebuggingEnabled: false,
  },

  plugins: {
    SplashScreen: {
      launchShowDuration: 800,
      launchAutoHide: true,
      backgroundColor: '#0a1220',
      showSpinner: false,
      splashFullScreen: true,
      splashImmersive: true,
    },
    StatusBar: {
      style: 'Dark',
      backgroundColor: '#0a1220',
    },
  },
};

export default config;
