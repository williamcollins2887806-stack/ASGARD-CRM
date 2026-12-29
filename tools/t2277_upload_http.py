# -*- coding: utf-8 -*-
"""Закрывает просчёт 2277 (is_final=true) и прикрепляет ТКП (docx) через API прода."""
import sys, io, json
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')
import paramiko
from pathlib import Path

KEY = None
for loader in (getattr(paramiko, "Ed25519Key", None), getattr(paramiko, "ECDSAKey", None), paramiko.RSAKey):
    if loader is None:
        continue
    try:
        KEY = loader.from_private_key_file(str(Path.home() / ".ssh" / "asgard_crm_deploy"))
        break
    except Exception:
        continue

def ssh():
    c = paramiko.SSHClient()
    c.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    c.connect("92.242.61.184", username="root", pkey=KEY, timeout=30, banner_timeout=30, auth_timeout=30)
    return c

if __name__ == '__main__':
    c = ssh()
    try:
        with c.open_sftp() as sftp:
            sftp.put(r"c:\Users\Nikita-ASGARD\ASGARD-CRM\tools\t2277_http.js", "/tmp/t2277_http.js")
            print('uploaded http script')
    finally:
        c.close()
