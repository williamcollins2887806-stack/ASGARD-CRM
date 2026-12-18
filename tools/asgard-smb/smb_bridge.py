#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
ASGARD shared drive — SMB-листинг для CRM.

Почему так: ядро CIFS на проде не умеет кириллицу (нет nls_utf8), а FUSE-мост
(smbnetfs) на каждый файл делает отдельный stat — 45 записей = 87 секунд.
Windows быстрый потому, что получает имена, размеры и даты ОДНИМ запросом
SMB2 QUERY_DIRECTORY. Этот сервис делает то же.

ВАЖНО про большие каталоги: один ответ SMB2 упирается в 64 КБ, поэтому
каталог на 3000 файлов отдаётся НЕСКОЛЬКИМИ пакетами. Забыть про листание —
значит потерять 90% файлов (ровно этот дефект был 16.12.2026 в СКАНЫ:
411 записей вместо 3065). Листаем до STATUS_NO_MORE_FILES.

Протокол: JSON построчно через stdin/stdout. Запускается из Node один раз,
держит tcp-соединение с файловым сервером.
"""
import sys
import os
import re
import uuid
import json
import time
import datetime
import traceback

from smbprotocol.connection import Connection
from smbprotocol.session import Session
from smbprotocol.tree import TreeConnect
from smbprotocol.open import (
    Open, CreateDisposition, FileAttributes, DirectoryAccessMask,
    ImpersonationLevel, ShareAccess, FileInformationClass, InfoType,
    SMB2QueryInfoRequest, SMB2QueryInfoResponse, SMB2SetInfoRequest,
)
from smbprotocol.file_info import FileAllInformation, FileRenameInformation
from smbprotocol.exceptions import NoMoreFiles, SMBResponseException

HOST = os.environ.get('SMB_HOST', '192.168.22.10')
SHARE = os.environ.get('SMB_SHARE', 'WorkFolder')
PASSWORD = os.environ.get('SMB_PASSWORD', '')

# Логин обязан быть 'domain\user' — сервер принимает только бэкслэш
# (проверено: 'asgard/userfolder' даёт STATUS_LOGON_FAILURE).
# Но как файл .env его ни читай — bash разворачивает \\ в \, а dotenv (Node)
# не разворачивает ничего и отдаёт двойной бэкслэш. Поэтому просто приводим
# значение к одному бэкслэшу: все варианты записи дают один и тот же логин.
_raw_user = os.environ.get('SMB_USER', 'asgard\\userfolder')
_parts = [p for p in re.split(r'[\\/]+', _raw_user.strip('\\/ ')) if p]
USER = '\\'.join(_parts) if _parts else 'asgard\\userfolder'

# Мусор, который не показываем и не индексируем.
JUNK = {'.DS_Store', 'Thumbs.db', 'desktop.ini', '$RECYCLE.BIN', 'System Volume Information'}
JUNK_PREFIX = ('~$', '.smbdelete', '._')


class Client:
    def __init__(self):
        self.conn = None
        self.sess = None
        self.tree = None

    def connect(self):
        if self.tree is not None:
            return
        conn = Connection(uuid.uuid4(), HOST, 445)
        conn.connect()
        sess = Session(conn, username=USER, password=PASSWORD)
        sess.connect()
        tree = TreeConnect(sess, '\\\\%s\\%s' % (HOST, SHARE))
        tree.connect()
        self.conn, self.sess, self.tree = conn, sess, tree

    def close(self):
        for obj in (self.tree, self.sess, self.conn):
            try:
                if obj is not None:
                    obj.disconnect()
            except Exception:
                pass
        self.tree = self.sess = self.conn = None

    def stat(self, rel_path):
        """Размер и mtime файла одним SMB2 QUERY_INFO (без FUSE).

        smbnetfs на проде отдаёт stat за 3–7 с (джиттер VPN 63–219 мс,
        каждый stat = roundtrip). SMB2 QUERY_INFO — ~200 мс.
        """
        self.connect()
        target = rel_path.strip('/').replace('\\', '/').replace('/', '\\')
        if not target:
            return {'exists': True, 'is_dir': True, 'size': None, 'mtime': None}
        f = Open(self.tree, target)
        try:
            f.create(
                ImpersonationLevel.Impersonation,
                0x80,  # FILE_READ_ATTRIBUTES
                FileAttributes.FILE_ATTRIBUTE_NORMAL,
                ShareAccess.FILE_SHARE_READ | ShareAccess.FILE_SHARE_WRITE | ShareAccess.FILE_SHARE_DELETE,
                CreateDisposition.FILE_OPEN,
                0,
            )
        except SMBResponseException as e:
            status = getattr(e, 'status', None)
            if status in (0xC0000034, 0xC000003A, 0xC000000F):
                return {'exists': False}
            raise
        try:
            req = SMB2QueryInfoRequest()
            req['info_type'] = InfoType.SMB2_0_INFO_FILE
            req['file_info_class'] = FileInformationClass.FILE_ALL_INFORMATION
            req['file_id'] = f.file_id
            req['output_buffer_length'] = 65536
            req['flags'] = 0
            req['buffer'] = b''
            raw = self.conn.send(req, self.sess.session_id, self.tree.tree_connect_id)
            resp = self.conn.receive(raw)
            qr = SMB2QueryInfoResponse()
            qr.unpack(resp['data'].get_value())
            info = qr.parse_buffer(FileAllInformation)
            size = info['standard_information']['end_of_file'].get_value()
            is_dir = bool(info['standard_information']['directory'].get_value())
            mt = info['basic_information']['last_write_time'].get_value()
            mtime = None
            if mt:
                # FILETIME: 100-нс интервалы с 1601-01-01
                try:
                    secs = mt / 10000000.0 - 11644473600
                    mtime = datetime.datetime.fromtimestamp(secs, datetime.timezone.utc).isoformat()
                except Exception:
                    mtime = None
            return {'exists': True, 'size': size, 'is_dir': is_dir, 'mtime': mtime}
        finally:
            try:
                f.close()
            except Exception:
                pass

    def rename(self, rel_from, rel_to):
        """Переименование/перемещение файла по SMB2 (FILE_RENAME_INFORMATION).

        Зачем: FUSE-rename на проде то падал с EIO, то занимал 7+ секунд
        (18.12.2026: 5 ошибок «EIO: i/o error, rename» на сканах). SMB2
        делает то же одним запросом.

        ВАЖНО (инцидент 18.12.2026): file_name в FILE_RENAME_INFORMATION —
        это ПУТЬ относительно root_directory. При root_directory=0 это путь
        от КОРНЯ шары, поэтому передавать только имя файла нельзя — файл
        уезжает в корень. Раньше так и было: 93 скана оказались в корне
        WorkFolder вместо своих папок.
        """
        self.connect()
        src = rel_from.strip('/').replace('\\', '/').replace('/', '\\')
        dst = rel_to.strip('/').replace('\\', '/').replace('/', '\\')
        if not src or not dst:
            raise ValueError('пустой путь для rename')
        f = Open(self.tree, src)
        f.create(
            ImpersonationLevel.Impersonation,
            0x10000,  # DELETE
            FileAttributes.FILE_ATTRIBUTE_NORMAL,
            ShareAccess.FILE_SHARE_READ | ShareAccess.FILE_SHARE_WRITE | ShareAccess.FILE_SHARE_DELETE,
            CreateDisposition.FILE_OPEN,
            0,
        )
        try:
            info = FileRenameInformation()
            info['replace_if_exists'] = False
            info['root_directory'] = 0
            # Полный путь от корня шары, а не только имя файла!
            info['file_name'] = dst.encode('utf-16-le')
            req = SMB2SetInfoRequest()
            req['info_type'] = InfoType.SMB2_0_INFO_FILE
            req['file_info_class'] = FileInformationClass.FILE_RENAME_INFORMATION
            req['file_id'] = f.file_id
            req['buffer'] = info.pack()
            raw = self.conn.send(req, self.sess.session_id, self.tree.tree_connect_id)
            self.conn.receive(raw)
            return {'ok': True}
        finally:
            try:
                f.close()
            except Exception:
                pass

    def listing(self, rel_path):
        """Все записи каталога: имена, размеры, даты, признак папки.

        Листает пакетами: SMB2 отдаёт максимум ~64 КБ за ответ, значит каталог
        на 3000 файлов придёт 8-10 пакетами. Останов только по NO_MORE_FILES.
        """
        self.connect()
        target = rel_path.strip('/').replace('/', '\\') or ''

        t0 = time.time()
        f = Open(self.tree, target if target else '')
        f.create(
            ImpersonationLevel.Impersonation,
            DirectoryAccessMask.FILE_LIST_DIRECTORY | DirectoryAccessMask.FILE_READ_ATTRIBUTES,
            FileAttributes.FILE_ATTRIBUTE_DIRECTORY,
            ShareAccess.FILE_SHARE_READ | ShareAccess.FILE_SHARE_WRITE,
            CreateDisposition.FILE_OPEN,
            0x00000001,  # FILE_DIRECTORY_FILE
        )

        entries = []
        first = True
        try:
            # Продолжение листинга: сервер держит позицию сам. Пустой pattern
            # сервер отвергает (STATUS_INVALID_PARAMETER), поэтому шлём '*'
            # всегда, а RESTART_SCANS — только на первом пакете.
            # Останов — по NO_MORE_FILES.
            while True:
                flags = 0x01 if first else 0x00  # SMB2_RESTART_SCANS
                try:
                    chunk = f.query_directory(
                        '*',
                        FileInformationClass.FILE_ID_BOTH_DIRECTORY_INFORMATION,
                        flags=flags,
                    )
                except NoMoreFiles:
                    # штатное завершение: сервер отдал всё, что было
                    break
                except SMBResponseException as e:
                    # на всякий случай: NoMoreFiles приходит и в этом виде
                    if getattr(e, 'status', None) == 0x80000006:
                        break
                    raise

                if not chunk:
                    break

                first = False
                entries.extend(chunk)
        finally:
            f.close()

        items = []
        for e in entries:
            raw = e['file_name'].get_value()
            name = raw.decode('utf-16-le', errors='replace')
            if name in ('.', '..'):
                continue
            if name in JUNK or name.startswith(JUNK_PREFIX):
                continue

            attrs = e['file_attributes'].get_value()
            is_dir = bool(attrs & 0x10)
            size = None if is_dir else e['end_of_file'].get_value()
            mt = e['last_write_time'].get_value()

            if isinstance(mt, datetime.datetime):
                mtime = mt.replace(tzinfo=datetime.timezone.utc).isoformat()
            else:
                mtime = None

            ext = None
            if not is_dir:
                dot = name.rfind('.')
                if dot > 0:
                    ext = name[dot:].lower()

            items.append({
                'name': name,
                'is_dir': is_dir,
                'size': size,
                'mtime': mtime,
                'ext': ext,
            })

        items.sort(key=lambda x: (not x['is_dir'], x['name'].lower()))
        return {'items': items, 'ms': round((time.time() - t0) * 1000), 'count': len(items)}


client = Client()


def respond(payload):
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + '\n')
    sys.stdout.flush()


def main():
    # Прогрев: рукопожатие при старте, чтобы первый запрос не платил за него.
    try:
        client.connect()
        respond({'ready': True})
    except Exception as e:
        respond({'ready': False, 'error': '%s: %s' % (type(e).__name__, e)})
        # НЕ остаёмся ждать stdin: Node при ready=false запустит новый процесс,
        # и старый навсегда висел бы в памяти (16.12.2026 — 5 висящих копий,
        # все с неудачным логином).
        return

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception as e:
            respond({'ok': False, 'error': 'bad json: %s' % e})
            continue

        op = req.get('op')
        rid = req.get('id')

        try:
            if op == 'ping':
                respond({'ok': True, 'id': rid, 'pong': True})
            elif op == 'list':
                res = client.listing(req.get('path') or '')
                respond({'ok': True, 'id': rid, 'items': res['items'],
                         'count': res['count'], 'ms': res['ms']})
            elif op == 'stat':
                res = client.stat(req.get('path') or '')
                respond({'ok': True, 'id': rid, **res})
            elif op == 'rename':
                res = client.rename(req.get('from') or '', req.get('to') or '')
                respond({'ok': True, 'id': rid, **(res or {})})
            elif op == 'reconnect':
                client.close()
                client.connect()
                respond({'ok': True, 'id': rid})
            elif op == 'quit':
                respond({'ok': True, 'id': rid})
                break
            else:
                respond({'ok': False, 'id': rid, 'error': 'unknown op %r' % op})
        except Exception as e:
            # Разрыв соединения — переподключаемся на следующем запросе
            try:
                client.close()
            except Exception:
                pass
            respond({'ok': False, 'id': rid,
                     'error': '%s: %s' % (type(e).__name__, str(e)[:300]),
                     'trace': traceback.format_exc()[-400:]})

    client.close()


if __name__ == '__main__':
    main()
