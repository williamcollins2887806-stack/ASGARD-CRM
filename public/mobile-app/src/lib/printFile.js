import { api } from '@/api/client';

/**
 * Печать файла на офисный принтер (Canon MF750C) из мобильной CRM.
 *
 * Как устроено: кнопка «Распечатать» стоит рядом со «Скачать» и шлёт сюда
 * тот же URL, что открывает «Скачать» (/api/files/download/..., /api/shared-drive/...,
 * /api/doc-registry/.../letter-file, /uploads/... и т.д.). Сервер сам забирает
 * файл с теми же правами, приводит к PDF и отправляет в CUPS.
 *
 * Файл с телефона (галерея / камера / Файлы) уходит multipart на /print/upload
 * и в хранилище CRM не сохраняется.
 *
 * @param {{url:string, fileName?:string, title?:string, printer?:string, copies?:number, duplex?:boolean}} opts
 * @returns {Promise<{ok:boolean, job?:object}>}
 */
export async function printFile({ url, fileName, title, printer, copies, duplex }) {
  const src = String(url || '').trim();
  if (!src) throw new Error('Не указан файл для печати');
  const payload = {
    url: src,
    file_name: fileName || undefined,
    title: title || fileName || undefined,
  };
  if (printer) payload.printer = printer;
  if (copies != null) payload.copies = copies;
  if (duplex != null) payload.duplex = !!duplex;
  const res = await api.post('/print', payload);
  if (!res || res.ok === false) {
    throw new Error(res?.error || 'Не удалось отправить на печать');
  }
  return res;
}

/**
 * Печать локального файла с устройства.
 * @param {File|Blob} file
 * @param {{fileName?:string, title?:string, printer?:string, copies?:number, duplex?:boolean}} [opts]
 */
export async function printLocalFile(file, opts = {}) {
  if (!file) throw new Error('Не выбран файл для печати');
  const fd = new FormData();
  const name = opts.fileName || file.name || 'файл';
  fd.append('file', file, name);
  fd.append('file_name', name);
  fd.append('title', opts.title || name);
  if (opts.printer) fd.append('printer', opts.printer);
  if (opts.copies != null) fd.append('copies', String(opts.copies));
  if (opts.duplex != null) fd.append('duplex', opts.duplex ? 'true' : 'false');
  const res = await api.postForm('/print/upload', fd);
  if (!res || res.ok === false) {
    throw new Error(res?.error || 'Не удалось отправить на печать');
  }
  return res;
}

/** Последние задания печати пользователя (для экрана «Печать» / отладки). */
export async function fetchPrintJobs(limit = 20) {
  return api.get(`/print/jobs?limit=${encodeURIComponent(limit)}`);
}

/** Список очередей принтера и принтер по умолчанию. */
export async function fetchPrinters() {
  return api.get('/print/printers');
}

/** Отменить задание (если ещё в очереди). */
export async function cancelPrintJob(id) {
  return api.post(`/print/jobs/${encodeURIComponent(id)}/cancel`, {});
}

export const PRINT_PRINTER_KEY = 'asgard_print_printer';

export function printerTitle(p) {
  if (!p) return 'принтер';
  return p.title || p.name || 'принтер';
}

export function printerStateLabel(p) {
  const st = String(p?.state || '').toLowerCase();
  if (!p) return '';
  if (p.accepting === false) return 'не принимает задания';
  if (st === 'idle') return 'свободен';
  if (st === 'printing') return 'печатает';
  if (st === 'stopped' || st === 'disabled') return 'остановлен';
  return st || '';
}
