#!/usr/bin/env node
'use strict';
/**
 * printer_keepalive.js — не даёт офисному принтеру Canon MF750C уйти в сон.
 *
 * Каждые 50 минут шлёт лёгкий IPP Get-Printer-Attributes на 192.168.22.72:631.
 * Ответ не важен — важен сам факт обращения: принтер остаётся в сети и
 * не засыпает по 60-минутному таймеру. Ничего не печатает.
 *
 * Запуск: node tools/printer_keepalive.js
 * Cron:   каждые 50 минут (см. crontab на проде):
 *         cd /var/www/asgard-crm && /usr/bin/node tools/printer_keepalive.js >> /var/log/asgard-printer-keepalive.log 2>&1
 */

const net = require('net');

const HOST = process.env.PRINT_KEEPALIVE_HOST || '192.168.22.72';
const PORT = Number(process.env.PRINT_KEEPALIVE_PORT || 631);
const TIMEOUT_MS = Number(process.env.PRINT_KEEPALIVE_TIMEOUT_MS || 8000);

function attr(tag, name, value) {
  const nb = Buffer.from(name, 'utf8');
  const vb = Buffer.from(String(value), 'utf8');
  const h = Buffer.alloc(1 + 2 + nb.length + 2);
  h[0] = tag;
  h.writeUInt16BE(nb.length, 1);
  nb.copy(h, 3);
  h.writeUInt16BE(vb.length, 3 + nb.length);
  return Buffer.concat([h, vb]);
}

function ippBody(uri) {
  const id = Buffer.alloc(4);
  id.writeUInt32BE(1);
  return Buffer.concat([
    Buffer.from([1, 1, 0x00, 0x0b]), // IPP 1.1, Get-Printer-Attributes
    id,
    Buffer.from([0x01]),
    attr(0x47, 'attributes-charset', 'utf-8'),
    attr(0x48, 'attributes-natural-language', 'en'),
    attr(0x45, 'printer-uri', uri),
    attr(0x45, 'requesting-user-name', 'asgard-keepalive'),
    attr(0x44, 'requested-attributes', 'printer-state'),
    Buffer.from([0x03]),
  ]);
}

function probe() {
  return new Promise((resolve) => {
    const uri = `ipp://${HOST}:${PORT}/ipp/print`;
    const body = ippBody(uri);
    const req = Buffer.concat([
      Buffer.from(
        `POST /ipp/print HTTP/1.0\r\nHost: ${HOST}\r\n` +
        `Content-Type: application/ipp\r\nContent-Length: ${body.length}\r\n\r\n`
      ),
      body,
    ]);
    const sock = net.createConnection({ host: HOST, port: PORT }, () => sock.write(req));
    let data = Buffer.alloc(0);
    let done = false;
    const finish = (ok, note) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch (_) {}
      resolve({ ok, note });
    };
    sock.setTimeout(TIMEOUT_MS, () => finish(false, 'timeout'));
    sock.on('data', (c) => { data = Buffer.concat([data, c]); });
    sock.on('end', () => {
      const ok = data.length > 8 && data.includes(Buffer.from('application/ipp'));
      finish(ok, ok ? `bytes=${data.length}` : `unexpected bytes=${data.length}`);
    });
    sock.on('error', (e) => finish(false, e.message));
  });
}

probe().then((r) => {
  const ts = new Date().toISOString();
  console.log(`${ts} printer keepalive ${HOST}:${PORT} -> ${r.ok ? 'OK' : 'FAIL'} (${r.note})`);
  process.exit(r.ok ? 0 : 1);
});
