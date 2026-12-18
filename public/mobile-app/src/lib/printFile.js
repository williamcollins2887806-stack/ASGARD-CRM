import { api } from '@/api/client';

/**
 * Печать файла на офисный принтер (Canon MF750C) из мобильной CRM.
 *
 * Как устроено: кнопка «Распечатать» стоит рядом со «Скачать» и шлёт сюда
 * тот же URL, что открывает «Скачать» (/api/files/download/..., /api/shared-drive/...,
 * /api/doc-registry/.../letter-file, /uploads/... и т.д.). Сервер сам забирает
 * файл с теми же правами, приводит к PDF и отправляет в CUPS.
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
