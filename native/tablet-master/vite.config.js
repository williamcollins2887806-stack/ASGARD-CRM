import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

/**
 * Планшет мастера.
 *
 * base: '/tablet/' — приложение живёт на https://asgard-crm.ru/tablet/
 * (этап 6.2 плана: сначала веб-проверка на планшете, потом APK).
 *
 * ВАЖНО: server.url в Capacitor НЕ используется (см. capacitor.config.ts).
 * Код обязан быть внутри бандла, иначе офлайна нет вовсе.
 */
export default defineConfig({
  base: '/tablet/',
  plugins: [react()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
    },
  },
  build: {
    outDir: '../../public/tablet',
    emptyOutDir: true,
    // Крупные чанки — это нормально для kiosk-приложения: оно грузится один раз
    // и работает из кэша. Дробление ради «красивых цифр» добавило бы задержку.
    chunkSizeWarningLimit: 1200,
  },
  server: {
    port: 5174,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:3000',
        changeOrigin: true,
      },
    },
  },
});
