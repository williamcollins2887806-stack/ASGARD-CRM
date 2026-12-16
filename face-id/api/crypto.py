"""AES-256-GCM для фото на диске.

Ключ берётся из FACE_MASTER_KEY (hex/base64/32 символа) или из файла
FACE_MASTER_KEY_FILE. Шифруем блоб целиком: nonce(12) || ciphertext+tag.
Без ключа файл не читается как изображение — это проверяется в тестах.
"""

from __future__ import annotations

import base64
import os
from pathlib import Path

NONCE = 12


def _decode_key(raw: str) -> bytes:
    raw = raw.strip()
    if len(raw) == 64:
        try:
            return bytes.fromhex(raw)
        except ValueError:
            pass
    try:
        b = base64.b64decode(raw, validate=True)
        if len(b) == 32:
            return b
    except Exception:
        pass
    return raw.encode("utf-8")[:32].ljust(32, b"\0")


def load_key() -> bytes:
    raw = os.environ.get("FACE_MASTER_KEY")
    if raw:
        return _decode_key(raw)

    path = os.environ.get("FACE_MASTER_KEY_FILE")
    if path and Path(path).exists():
        return _decode_key(Path(path).read_text(encoding="utf-8"))

    raise RuntimeError(
        "Не задан ключ шифрования: FACE_MASTER_KEY или FACE_MASTER_KEY_FILE. "
        "Сгенерировать: python -c \"import os;print(os.urandom(32).hex())\""
    )


def encrypt(data: bytes, key: bytes | None = None) -> bytes:
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM

    key = key or load_key()
    nonce = os.urandom(NONCE)
    ct = AESGCM(key).encrypt(nonce, data, None)
    return nonce + ct


def decrypt(blob: bytes, key: bytes | None = None) -> bytes:
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM

    key = key or load_key()
    if len(blob) <= NONCE:
        raise ValueError("Слишком короткий шифроблоб")
    nonce, ct = blob[:NONCE], blob[NONCE:]
    return AESGCM(key).decrypt(nonce, ct, None)
