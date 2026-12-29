#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Выгрузить переписки/логи Мимира и Олава за 7 дней для разбора агентами."""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
import paramiko

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "tests" / "reports" / "week-mimir-olav"
OUT.mkdir(parents=True, exist_ok=True)

REMOTE = r'''
const { execSync } = require('child_process');
const fs = require('fs');

function q(sql) {
  // psql не понимает \n внутри -c: сворачиваем переводы строк в пробелы
  const one = String(sql).replace(/\s*\n\s*/g, ' ').replace(/"/g, '\\"');
  const cmd = 'export PGPASSWORD=123456789; psql -U asgard -d asgard_crm -Atc "' + one + '"';
  const out = execSync(cmd, { encoding: 'utf8', maxBuffer: 1024 * 1024 * 128 });
  return out.trim();
}
function qj(sql) {
  const rows = q("SELECT coalesce(json_agg(t), '[]'::json) FROM (" + sql + ") t");
  return JSON.parse(rows || '[]');
}

// 1. Беседы за 7 дней с сообщениями
const convs = qj(`
  SELECT c.id, c.user_id, u.name AS user_name, u.role AS user_role, c.title,
         c.metadata, c.message_count, c.created_at, c.last_message_at,
         (SELECT json_agg(json_build_object('id', m.id, 'role', m.role, 'content', left(m.content, 12000),
                                            'metadata', m.metadata, 'created_at', m.created_at) ORDER BY m.id)
            FROM mimir_messages m WHERE m.conversation_id = c.id
              AND m.created_at >= NOW() - INTERVAL '7 days') AS messages
    FROM mimir_conversations c
    LEFT JOIN users u ON u.id = c.user_id
   WHERE coalesce(c.last_message_at, c.updated_at) >= NOW() - INTERVAL '7 days'
   ORDER BY c.last_message_at DESC NULLS LAST`);
console.log('CONVS', convs.length);

// 2. Прогоны чата за 7 дней
const runs = qj(`
  SELECT r.* FROM mimir_chat_runs r
   WHERE r.started_at >= NOW() - INTERVAL '7 days'
   ORDER BY r.started_at DESC`);
console.log('RUNS', runs.length);

// 3. Трассы за 7 дней
const traces = qj(`
  SELECT * FROM mimir_chat_traces
   WHERE started_at >= NOW() - INTERVAL '7 days'
   ORDER BY started_at DESC`);
console.log('TRACES', traces.length);

// 4. Сессии Олава (mimir_live_sessions) за 7 дней
const live = qj(`
  SELECT s.*, u.name AS user_name, u.role AS user_role
    FROM mimir_live_sessions s
    LEFT JOIN users u ON u.id = s.user_id
   WHERE s.started_at >= NOW() - INTERVAL '7 days'
   ORDER BY s.started_at DESC`);
console.log('LIVE', live.length);

// 5. chat_messages Олава (если есть) / голосовые сообщения в mimir_messages
const liveMsgs = qj(`
  SELECT m.id, m.conversation_id, c.title, m.role, left(m.content, 8000) AS content,
         m.metadata, m.created_at
    FROM mimir_messages m JOIN mimir_conversations c ON c.id = m.conversation_id
   WHERE m.created_at >= NOW() - INTERVAL '7 days'
     AND (c.metadata->>'kind' = 'live' OR c.title ILIKE '%голос%' OR c.metadata::text ILIKE '%olav%' OR c.metadata::text ILIKE '%live%')
   ORDER BY m.conversation_id, m.id`);
console.log('LIVE_MSGS', liveMsgs.length);

// 6. ai_analysis_log / auto
const aiLog = qj(`
  SELECT * FROM ai_analysis_log WHERE created_at >= NOW() - INTERVAL '7 days' ORDER BY created_at DESC`);
console.log('AI_LOG', aiLog.length);

// 7. usage log (если есть)
let usage = [];
try { usage = qj(`SELECT * FROM mimir_usage_log WHERE created_at >= NOW() - INTERVAL '7 days' ORDER BY created_at DESC`); } catch (e) { usage = []; }
console.log('USAGE', usage.length);

fs.writeFileSync('/tmp/week-mimir-olav.json', JSON.stringify({ convs, runs, traces, live, liveMsgs, aiLog, usage }, null, 2));
console.log('JSON_OK', fs.statSync('/tmp/week-mimir-olav.json').size);
'''


def main():
    p = str(Path.home() / ".ssh" / "asgard_crm_deploy")
    k = None
    for L in (getattr(paramiko, "Ed25519Key", None), getattr(paramiko, "ECDSAKey", None), paramiko.RSAKey):
        if not L:
            continue
        try:
            k = L.from_private_key_file(p)
            break
        except Exception:
            pass
    c = paramiko.SSHClient()
    c.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    c.connect("92.242.61.184", username="root", pkey=k, timeout=25)
    with c.open_sftp() as sftp:
        with sftp.file("/tmp/dump_week.js", "w") as f:
            f.write(REMOTE)
    _i, o, e = c.exec_command("node /tmp/dump_week.js", timeout=300)
    print(o.read().decode("utf-8", "replace")[:2000])
    err = e.read().decode("utf-8", "replace")
    if err.strip():
        print("STDERR", err[:1500])
    with c.open_sftp() as sftp:
        sftp.get("/tmp/week-mimir-olav.json", str(OUT / "week-data.json"))
        print("saved", OUT / "week-data.json", (OUT / "week-data.json").stat().st_size)

    # Журнал: ошибки/предупреждения Мимира/Олава за 7 дней
    cmds = [
        ("journal-errors-mimir.log",
         "journalctl -u asgard-crm --since '7 days ago' --no-pager -o cat | grep -Ei 'mimir|olav|mimir-live|live_session|voice|gpt-live' | grep -Ei 'error|warn|fail|timeout|exception|abort|refus|422|400|500|502|503' | tail -3000"),
        ("journal-mimir-chat.log",
         "journalctl -u asgard-crm --since '7 days ago' --no-pager -o cat | grep -Ei '\\[mimir-chat\\]|\\[mimir-live\\]|\\[mimir agent\\]|\\[mimir-brain\\]|\\[mimir\\]' | tail -4000"),
        ("journal-mimir-errors-detail.log",
         "journalctl -u asgard-crm --since '7 days ago' --no-pager -o short-iso | grep -Ei 'mimir' | grep -Ei '\"level\":(40|50|60)|ERR|Error|failed' | tail -2500"),
        ("client-errors.log",
         "journalctl -u asgard-crm --since '7 days ago' --no-pager -o cat | grep -Ei 'client-error|\\[client-error\\]|\"endpoint\".*mimir|\"endpoint\".*h/|mimir_chat|mimir_chat_app|mimir-live' | tail -1500"),
    ]
    for fname, cmd in cmds:
        _i, o, e = c.exec_command(cmd, timeout=180)
        data = o.read().decode("utf-8", "replace")
        (OUT / fname).write_text(data, encoding="utf-8")
        print(fname, len(data.splitlines()), "lines")
    c.close()


if __name__ == "__main__":
    main()
