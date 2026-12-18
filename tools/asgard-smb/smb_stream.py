#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
ASGARD shared drive — потоковое чтение файла по SMB2 (для скачивания/видео).

Почему отдельный скрипт, а не FUSE-мост: smbnetfs на проде отдавал ~9 КБ/с
(17.12.2026: видео 158 КБ читалось 17 секунд, xlsx 2 с), а прямой SMB2 через
smbprotocol — ~400 КБ/с. Разница в 45 раз. Для листинга уже есть smb_bridge.py,
этот скрипт отвечает только за поток байт.

Протокол: аргументы argv[1]=rel_path, argv[2]=offset (0), argv[3]=length (0 = до конца).
Пишет сырые байты в stdout. Ошибки — в stderr, код возврата != 0.
Соответствие размера и диапазона проверяет вызывающая сторона (Node).
"""
import os
import sys
import re
import uuid

from smbprotocol.connection import Connection
from smbprotocol.session import Session
from smbprotocol.tree import TreeConnect
from smbprotocol.open import (
    Open, CreateDisposition, FileAttributes, ImpersonationLevel, ShareAccess,
)
from smbprotocol.exceptions import EndOfFile

HOST = os.environ.get('SMB_HOST', '192.168.22.10')
SHARE = os.environ.get('SMB_SHARE', 'WorkFolder')
PASSWORD = os.environ.get('SMB_PASSWORD', '')

_raw_user = os.environ.get('SMB_USER', 'asgard\\userfolder')
_parts = [p for p in re.split(r'[\\/]+', _raw_user.strip('\\/ ')) if p]
USER = '\\'.join(_parts) if _parts else 'asgard\\userfolder'

CHUNK = 1024 * 1024  # 1 МиБ: замер 17.12.2026 дал максимальную скорость


def write_file(rel, size_hint=0):
    """Запись файла по SMB2 из stdin (загрузка в общую папку).

    FUSE-запись на проде зависала: dd 1 МиБ не завершился за 180 с
    (17.12.2026). SMB2-запись идёт по тому же каналу, что и чтение.
    """
    conn = sess = tree = None
    try:
        conn = Connection(uuid.uuid4(), HOST, 445)
        conn.connect()
        sess = Session(conn, username=USER, password=PASSWORD)
        sess.connect()
        tree = TreeConnect(sess, '\\\\%s\\%s' % (HOST, SHARE))
        tree.connect()

        f = Open(tree, rel)
        f.create(
            ImpersonationLevel.Impersonation,
            0x2 | 0x4,  # FILE_WRITE_DATA | FILE_APPEND_DATA
            FileAttributes.FILE_ATTRIBUTE_NORMAL,
            ShareAccess.FILE_SHARE_READ | ShareAccess.FILE_SHARE_WRITE | ShareAccess.FILE_SHARE_DELETE,
            CreateDisposition.FILE_OVERWRITE_IF,
            0,
        )
        inp = sys.stdin.buffer
        pos = 0
        while True:
            chunk = inp.read(CHUNK)
            if not chunk:
                break
            f.write(chunk, pos)
            pos += len(chunk)
        f.flush()
        try:
            f.close()
        except Exception:
            pass
        return 0
    except Exception as e:
        sys.stderr.write('%s: %s\n' % (type(e).__name__, e))
        return 1


def main():
    if len(sys.argv) >= 2 and sys.argv[1] == '--write':
        if len(sys.argv) < 3:
            sys.stderr.write('usage: smb_stream.py --write <rel_path>\n')
            return 2
        return write_file(sys.argv[2].replace('/', '\\').strip('\\'))

    if len(sys.argv) < 2:
        sys.stderr.write('usage: smb_stream.py <rel_path> [offset] [length]\n')
        return 2

    rel = sys.argv[1].replace('/', '\\').strip('\\')
    offset = int(sys.argv[2]) if len(sys.argv) > 2 else 0
    length = int(sys.argv[3]) if len(sys.argv) > 3 else 0

    conn = sess = tree = None
    try:
        conn = Connection(uuid.uuid4(), HOST, 445)
        conn.connect()
        sess = Session(conn, username=USER, password=PASSWORD)
        sess.connect()
        tree = TreeConnect(sess, '\\\\%s\\%s' % (HOST, SHARE))
        tree.connect()

        f = Open(tree, rel)
        f.create(
            ImpersonationLevel.Impersonation,
            0x1 | 0x80,  # FILE_READ_DATA | FILE_READ_ATTRIBUTES
            FileAttributes.FILE_ATTRIBUTE_NORMAL,
            ShareAccess.FILE_SHARE_READ | ShareAccess.FILE_SHARE_WRITE | ShareAccess.FILE_SHARE_DELETE,
            CreateDisposition.FILE_OPEN,
            0,
        )

        out = sys.stdout.buffer
        pos = offset
        remaining = length if length > 0 else None
        while remaining is None or remaining > 0:
            want = CHUNK if remaining is None else min(CHUNK, remaining)
            try:
                chunk = f.read(pos, want)
            except EndOfFile:
                break
            if not chunk:
                break
            out.write(chunk)
            out.flush()
            pos += len(chunk)
            if remaining is not None:
                remaining -= len(chunk)
        try:
            f.close()
        except Exception:
            pass
        return 0
    except BrokenPipeError:
        # Клиент закрыл соединение (перемотка видео) — штатное завершение.
        return 0
    except Exception as e:
        sys.stderr.write('%s: %s\n' % (type(e).__name__, e))
        return 1


if __name__ == '__main__':
    sys.exit(main())
