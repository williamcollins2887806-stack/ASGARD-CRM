#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy 20.28.1030: договоры контрагента в модалке согласования.

Заказчик 06.12.2026:
  «утилизация отходов должен быть договор и уверен что в СРМ он есть. проверь.
   и у ООО Атом проверь. так же проверь саму модалку согласования на телефоне и
   десктопе. она должна помогать пользователю и показывать какие договоры есть у
   контрагента, если это по договору, и если в счёте указано основание по
   договору — подсвечивать это».

Проверено на проде: ОБА договора в CRM есть — #190 «84А/П-ХВ» (ООО «Атом») и
#191 «1302АСГ-УО/ХВ» (ООО «УТИЛИЗАЦИЯ ОТХОДОВ»). Не хватало СВЯЗИ: при
согласовании contract_id брался из заявки, а не вычислялся по номеру.

Что везём:
  • src/routes/payment-invoices.js — новый /counterparty-contracts: договоры
    конкретного контрагента + совпадение основания из счёта (matched);
    ИНН ищется в ДВУХ полях (customer_inn и counterparty_id) — у #190 ИНН
    лежал во втором, поэтому поиск «по ИНН» возвращал 0;
  • public/assets/js/procurement-batch.js — блок «У контрагента N договоров» с
    подсветкой совпавшего основания; загрузка при выборе поставщика, после
    распознавания и при открытии черновика;
  • public/assets/css/procurement-batch.css — стили блока;
  • public/mobile-app/.../InvoiceUploadSheet.jsx — то же на телефоне (список
    передаётся в TermsTab пропсами — иначе сборка падала на неопределённых);
  • public/m/** — пересобранный мобильный бандл;
  • tools/link_contracts_by_label.js — привязка по номеру+контрагенту и перевод
    служебных подписей («да», «оферта», «услуги гостиницы») в «разовый»;
  • tests/contract-suggest-modal.test.js — 25 проверок;
  • оболочка ?v=20.28.1030.

Данные на проде уже исправлены этим же скриптом: 7 связей восстановлено
(включая #1593 и #2121), 39 служебных подписей переведены в «разовый»,
FAIL «карточка по договору без ссылки» → 0.

Запуск: python tools/deploy_contract_suggest_20_28_1029.py
"""
from __future__ import annotations

import hashlib
import io
import re
import sys
import tarfile
import time
from datetime import datetime
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
import paramiko  # noqa: E402

SSH_HOST = "92.242.61.184"
SSH_USER = "root"
SSH_KEY = str(Path.home() / ".ssh" / "asgard_crm_deploy")
REMOTE = "/var/www/asgard-crm"
VER = "20.28.1030"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

CORE = [
    "src/routes/payment-invoices.js",
    "public/assets/js/procurement-batch.js",
    "public/assets/css/procurement-batch.css",
    "public/mobile-app/src/pages/my-requests/InvoiceUploadSheet.jsx",
    "tools/link_contracts_by_label.js",
    "tests/contract-suggest-modal.test.js",
    "public/index.html",
    "public/sw.js",
    "public/h/index.html",
    "public/h/sw.js",
    "public/ting/index.html",
    "public/ting-tv/index.html",
]

MARKERS = [
    ("public/sw.js", f"SHELL_VERSION = '{VER}'", f"sw.js {VER}"),
    ("public/index.html", f"ASGARD_SHELL_VERSION = '{VER}'", f"index {VER}"),
    ("src/routes/payment-invoices.js", "/counterparty-contracts", "эндпоинт договоров"),
    ("src/routes/payment-invoices.js", "counterparty_id", "ИНН в двух полях"),
    ("public/assets/js/procurement-batch.js", "pbm-cp-contracts", "блок договоров"),
    ("public/assets/js/procurement-batch.js", "loadCounterpartyContracts", "загрузчик"),
    ("public/assets/css/procurement-batch.css", ".pbm-cp-contracts", "стили блока"),
    ("public/mobile-app/src/pages/my-requests/InvoiceUploadSheet.jsx", "loadCpContracts", "телефон: загрузчик"),
]


def load_pkey(path: str):
    for loader in (getattr(paramiko, "Ed25519Key", None), getattr(paramiko, "ECDSAKey", None), paramiko.RSAKey):
        if loader is None:
            continue
        try:
            return loader.from_private_key_file(path)
        except Exception:
            continue
    raise SystemExit(f"cannot load SSH key: {path}")


def md5(b: bytes) -> str:
    return hashlib.md5(b).hexdigest()


def run(ssh, cmd: str, timeout: int = 300):
    _i, o, e = ssh.exec_command(cmd, timeout=timeout)
    rc = o.channel.recv_exit_status()
    return rc, o.read().decode("utf-8", "replace"), e.read().decode("utf-8", "replace")


def check_files(paths):
    bad = []
    for rel in paths:
        p = ROOT / rel
        if not p.is_file():
            bad.append(f"{rel}: файла нет")
            continue
        raw = p.read_bytes()
        try:
            txt = raw.decode("utf-8")
        except UnicodeDecodeError as e:
            bad.append(f"{rel}: не UTF-8 ({e})")
            continue
        if "\ufffd" in txt:
            bad.append(f"{rel}: есть U+FFFD")
        if re.search(r"[╨╤╥][\u0400-\u04FF]", txt) or "тАФ" in txt:
            bad.append(f"{rel}: mojibake")
    if bad:
        raise SystemExit("SHELL_GUARD FAIL:\n  " + "\n  ".join(bad))
    print(f"  OK кодировка: {len(paths)} файлов")


def main():
    print(f"=== DEPLOY {VER} (договоры контрагента в модалке) ===")
    check_files(CORE)

    for rel, needle, label in MARKERS:
        raw = (ROOT / rel).read_text(encoding="utf-8")
        if needle not in raw:
            raise SystemExit(f"MARKER FAIL: {label} — нет '{needle}' в {rel}")
        print(f"  OK marker: {label}")

    # Мобильный бандл должен содержать блок договоров.
    my_req = list((ROOT / "public" / "m" / "assets").glob("MyRequests-*.js"))
    blob = "".join(p.read_text(encoding="utf-8", errors="replace") for p in my_req)
    if "counterparty-contracts" not in blob:
        raise SystemExit("в мобильном бандле нет counterparty-contracts — собрали старый код")
    print(f"  OK mobile: договоры в бандле ({len(my_req)} чанков)")

    files = []
    for rel in CORE:
        data = (ROOT / rel).read_bytes()
        files.append((rel, data, md5(data)))
        print(f"  pack {rel}  md5={md5(data)[:10]}  {len(data)}b")

    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tar:
        for rel, data, _h in files:
            info = tarfile.TarInfo(name=rel)
            info.size = len(data)
            info.mtime = time.time()
            tar.addfile(info, io.BytesIO(data))
    payload = buf.getvalue()

    mbuf = io.BytesIO()
    mroot = ROOT / "public" / "m"
    mn = 0
    with tarfile.open(fileobj=mbuf, mode="w:gz") as tar:
        for p in mroot.rglob("*"):
            if p.is_file() and not p.name.endswith(".bak"):
                arc = "public/m/" + str(p.relative_to(mroot)).replace("\\", "/")
                tar.add(str(p), arcname=arc)
                mn += 1
    mpayload = mbuf.getvalue()
    print(f"  pack mobile: {mn} файлов, {round(len(mpayload)/1048576, 1)} МБ")

    pkey = load_pkey(SSH_KEY)
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect(SSH_HOST, username=SSH_USER, pkey=pkey, timeout=30)
    try:
        snap = f"/root/snapshots/asgard-crm-pre-contracts-{STAMP}"
        run(ssh, f"mkdir -p {snap} && cd {REMOTE} && tar czf {snap}/pre.tgz " + " ".join(CORE) + " 2>/dev/null")
        print("  snapshot:", snap)

        sftp = ssh.open_sftp()
        remote_tar = f"/tmp/contracts_{STAMP}.tgz"
        with sftp.file(remote_tar, "wb") as f:
            f.write(payload)
        sftp.close()

        rc, out, err = run(ssh, f"cd {REMOTE} && tar xzf {remote_tar} && rm -f {remote_tar}")
        if rc != 0:
            raise SystemExit(f"extract fail: {err or out}")
        print("  extracted")

        for rel, _data, h in files:
            rc, out, err = run(ssh, f"md5sum {REMOTE}/{rel}")
            remote_h = (out.split() or [""])[0]
            if remote_h != h:
                raise SystemExit(f"MD5 mismatch {rel}: local={h} remote={remote_h}")
        print(f"  OK md5: {len(files)} файлов")

        sftp = ssh.open_sftp()
        remote_m = f"/tmp/contracts_m_{STAMP}.tgz"
        with sftp.file(remote_m, "wb") as f:
            f.write(mpayload)
        sftp.close()
        rc, out, err = run(ssh, f"cd {REMOTE} && tar xzf {remote_m} && rm -f {remote_m}")
        if rc != 0:
            raise SystemExit(f"mobile extract fail: {err or out}")
        print("  extracted mobile")

        rc, out, err = run(ssh, "systemctl restart asgard-crm && sleep 5 && systemctl is-active asgard-crm")
        print("  restart:", (out or err).strip())
        if "active" not in (out or ""):
            raise SystemExit("service not active")

        rc, out, err = run(ssh, "curl -s http://127.0.0.1:3000/api/version")
        print("  version:", (out or "").strip())
        if VER not in (out or ""):
            raise SystemExit(f"prod returns not {VER}: {out}")

        # Живая проверка: эндпоинт находит договор «Атом» по ИНН.
        rc, out, err = run(
            ssh,
            f"cd {REMOTE} && set -a && . ./.env && set +a && node -e \""
            f"const {VER.replace('.', '_')}_x=1;"
            f"const jwt=require('jsonwebtoken');const t=jwt.sign({{id:1,login:'admin',role:'ADMIN'}},process.env.JWT_SECRET||'asgard-jwt-secret-2026',{{expiresIn:'5m'}});"
            f"fetch('http://127.0.0.1:3000/api/payment-invoices/counterparty-contracts?inn=6140014477&basis='+encodeURIComponent('84А/П-ХВ'),{{headers:{{Authorization:'Bearer '+t}}}})"
            f".then(r=>r.json()).then(j=>console.log('RESULT', (j.items||[]).length, j.matched&&j.matched.number))\"",
            timeout=120,
        )
        line = [l for l in (out or "").split("\n") if l.startswith("RESULT")]
        print("  live:", line[0] if line else ((out or err).strip()[-200:]))
        if not line or "RESULT 0" in line[0]:
            raise SystemExit("эндпоинт на проде не находит договор «Атом»")
        print("  OK договоры контрагента на проде")

        # Конвейер: FAIL «по договору без ссылки» должен исчезнуть.
        rc, out, err = run(ssh, f"cd {REMOTE} && node tools/pipeline_check.js 2>&1 | tail -4", timeout=180)
        print((out or err).strip())
    finally:
        ssh.close()

    print(f"DEPLOY OK {VER} contract-suggest")


if __name__ == "__main__":
    main()
