#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""D-586 deploy: В«Р’СЃРµ Р·Р°СЏРІРєРё Рё С‚РµРЅРґРµСЂС‹В» (API + desktop vanilla + mobile /m/), shell 20.28.1143.

Deploy order:
  1. pre-flight: shell_guard --expect-version 20.28.1143 --deploy-gate
  2. snapshot on prod (/root/snapshots/)
  3. upload files (backend + desktop shell + /m/ bundle) via tar
  4. restart asgard-crm, health check
"""
import sys, tarfile, tempfile, time
from datetime import datetime
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
import shell_guard  # noqa: E402
import paramiko

VER = "20.28.1144"
SSH_HOST = "92.242.61.184"
SSH_USER = "root"
SSH_KEY = str(Path.home() / ".ssh" / "asgard_crm_deploy")
REMOTE = "/var/www/asgard-crm"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

# Backend + desktop shell (vanilla) + shell-version bumps
FILES = [
    "src/index.js",
    "src/routes/unified-feed.js",
    "src/services/search-synonyms.js",
    "public/index.html",
    "public/sw.js",
    "public/assets/js/app.js",
    "public/assets/js/global_search.js",
    "public/assets/js/unified_feed.js",
    "public/h/index.html",
    "public/h/sw.js",
    "public/ting/index.html",
    "public/ting-tv/index.html",
    "public/game/oil-asgard/index.html",
]


def load_pkey(path: str):
    for loader in (
        getattr(paramiko, "Ed25519Key", None),
        getattr(paramiko, "ECDSAKey", None),
        paramiko.RSAKey,
    ):
        if not loader:
            continue
        try:
            return loader.from_private_key_file(path)
        except Exception:
            continue
    raise SystemExit(f"cannot load SSH key: {path}")


def main() -> int:
    print("=== 0. PRE-FLIGHT shell_guard ===")
    shell_guard.assert_ok(base_dir=str(ROOT), expect_version=VER, deploy_gate=True)
    print("shell_guard: OK")

    for rel in FILES:
        if not (ROOT / rel).is_file():
            raise SystemExit(f"missing: {rel}")
    m_dir = ROOT / "public" / "m"
    if not (m_dir / "index.html").is_file() or not (m_dir / "assets").is_dir():
        raise SystemExit("missing mobile build public/m")
    entry = None
    for line in (m_dir / "index.html").read_text(encoding="utf-8").splitlines():
        if 'src="/m/assets/index-' in line:
            entry = line.split('src="/m/')[1].split('"')[0]
            break
    print(f"mobile entry: {entry}")

    key = load_pkey(SSH_KEY)
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect(SSH_HOST, username=SSH_USER, pkey=key, timeout=45)

    def run(cmd: str, check: bool = True, timeout: int = 900) -> str:
        print(f"$ {cmd[:220]}")
        _i, o, e = ssh.exec_command(cmd, timeout=timeout)
        out = o.read().decode("utf-8", "replace")
        err = e.read().decode("utf-8", "replace")
        code = o.channel.recv_exit_status()
        if out.strip():
            print(out.rstrip())
        if err.strip():
            print(err.rstrip()[:1500], file=sys.stderr)
        if check and code != 0:
            raise SystemExit(f"remote exit {code}: {cmd}")
        return out

    # 1. Snapshot (files we are about to touch + mobile bundle index)
    snap = f"/root/snapshots/asgard-crm-pre-d586b-{STAMP}.tgz"
    snap_list = " ".join(
        f for f in FILES
        if f not in ("src/routes/unified-feed.js", "src/services/search-synonyms.js",
                     "public/assets/js/unified_feed.js")
    )
    run(
        "mkdir -p /root/snapshots && tar -czf {snap} -C {remote} {files} public/m/index.html 2>/dev/null || true".format(
            snap=snap, remote=REMOTE, files=snap_list
        )
    )
    print(f"snapshot: {snap}")

    # 2. Stage tar: backend + shell + mobile bundle
    stage = Path(tempfile.mkdtemp(prefix="d586b-"))
    for rel in FILES:
        dest = stage / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes((ROOT / rel).read_bytes())

    tar_path = Path(tempfile.gettempdir()) / f"d586b-{STAMP}.tar.gz"
    with tarfile.open(tar_path, "w:gz") as tar:
        for rel in FILES:
            tar.add(stage / rel, arcname=rel)
        # whole mobile bundle (new hashed chunks + index.html)
        tar.add(str(m_dir / "assets"), arcname="public/m/assets")
        tar.add(str(m_dir / "index.html"), arcname="public/m/index.html")

    sftp = ssh.open_sftp()
    remote_tar = f"/tmp/d586b-{STAMP}.tar.gz"
    sftp.put(str(tar_path), remote_tar)
    sftp.close()

    # 3. Extract, permissions, restart
    run(f"tar -xzf {remote_tar} -C {REMOTE}")
    run(f"rm -f {remote_tar}")
    run(f"find {REMOTE}/public/m/assets -type f -exec chmod 644 {{}} \\;")
    run(f"chmod 755 {REMOTE}/public/m/assets")
    run("chown -R www-data:www-data {}/public/m/assets {}/public/m/index.html 2>/dev/null || true".format(REMOTE, REMOTE))
    run("chown www-data:www-data {}/public/index.html {}/public/sw.js {}/public/assets/js/unified_feed.js {}/public/assets/js/app.js {}/public/assets/js/global_search.js {}/src/routes/unified-feed.js {}/src/services/search-synonyms.js {}/src/index.js 2>/dev/null || true".format(*([REMOTE] * 8)))

    run("systemctl restart asgard-crm")
    for _ in range(30):
        time.sleep(2)
        st = run("systemctl is-active asgard-crm", check=False).strip()
        if st == "active":
            break
    run("systemctl is-active asgard-crm")

    # 4. Post-checks
    run(f"curl -s -o /dev/null -w 'health:%{{http_code}}\\n' http://127.0.0.1:3000/api/health")
    run(f"curl -s http://127.0.0.1:3000/api/version")
    run(f"cd {REMOTE} && echo SHELL=$(grep -o \"ASGARD_SHELL_VERSION = '[^']*'\" public/index.html) && echo UNIFIED_LINE=$(grep -c unified_feed public/index.html)")
    run(f"cd {REMOTE} && ls -la public/assets/js/unified_feed.js src/routes/unified-feed.js src/services/search-synonyms.js public/m/assets/UnifiedFeed-*.js")
    run(f"cd {REMOTE} && grep -o 'assets/index-[A-Za-z0-9_-]*\\.js' public/m/index.html | head -1")
    print("=== DEPLOY OK ===", VER)
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

