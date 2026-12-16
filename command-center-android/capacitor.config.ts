import type { CapacitorConfig } from '@capacitor/cli';

/**
 * Локальный shell (www) — деплой CRM не перезагружает WebView.
 * API: https://asgard-crm.ru (см. www/config.js).
 */
const config: CapacitorConfig = {
  appId: 'com.asgard.command.tv',
  appName: 'Асгард Чертог',
  webDir: 'www',
  android: {
    allowMixedContent: false,
    backgroundColor: '#0A0E18'
  }
};

export default config;
