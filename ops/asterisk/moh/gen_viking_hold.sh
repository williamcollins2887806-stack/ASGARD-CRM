#!/bin/bash
# Викингская мелодия ожидания для Asterisk MOH (8 kHz mono WAV).
# D-minor drone + рог/пятые — без вокала, закольцовывается.
set -euo pipefail
OUT_DIR="${1:-/var/lib/asterisk/moh}"
mkdir -p "$OUT_DIR"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# 8 фраз по ~8с ≈ 64с
sox -n -r 8000 -c 1 "$TMP/p1.wav" synth 8 sine 73.42 sine 110.00 vol 0.22 fade t 0.08 8 0.6
sox -n -r 8000 -c 1 "$TMP/p2.wav" synth 8 sine 82.41 sine 123.47 vol 0.20 fade t 0.08 8 0.6
sox -n -r 8000 -c 1 "$TMP/p3.wav" synth 8 sine 87.31 sine 130.81 vol 0.18 fade t 0.08 8 0.6
sox -n -r 8000 -c 1 "$TMP/p4.wav" synth 8 sine 98.00 sine 146.83 vol 0.17 fade t 0.08 8 0.6
sox -n -r 8000 -c 1 "$TMP/p5.wav" synth 8 sine 110.00 sine 164.81 vol 0.16 fade t 0.08 8 0.6
sox -n -r 8000 -c 1 "$TMP/p6.wav" synth 8 sine 98.00 sine 146.83 vol 0.17 fade t 0.08 8 0.6
sox -n -r 8000 -c 1 "$TMP/p7.wav" synth 8 sine 82.41 sine 123.47 vol 0.19 fade t 0.08 8 0.6
sox -n -r 8000 -c 1 "$TMP/p8.wav" synth 8 sine 73.42 sine 146.83 vol 0.21 fade t 0.08 8 1.2

sox "$TMP/p1.wav" "$TMP/p2.wav" "$TMP/p3.wav" "$TMP/p4.wav" \
    "$TMP/p5.wav" "$TMP/p6.wav" "$TMP/p7.wav" "$TMP/p8.wav" \
    "$TMP/raw.wav"

# Лёгкий «рог» поверх + реверб
sox -n -r 8000 -c 1 "$TMP/horn.wav" synth 64 sine 220 sine 329.63 vol 0.06 fade t 0.5 64 2
sox -m -v 1 "$TMP/raw.wav" -v 0.7 "$TMP/horn.wav" "$TMP/mix.wav" reverb 35 50 40

# Нормализация под телефон
sox "$TMP/mix.wav" "$OUT_DIR/viking_hold.wav" gain -n -3 bass +3 treble -2
# Запасной gsm
sox "$OUT_DIR/viking_hold.wav" -r 8000 -c 1 "$OUT_DIR/viking_hold.gsm"
chown -R asterisk:asterisk "$OUT_DIR" 2>/dev/null || true
chmod 644 "$OUT_DIR"/viking_hold.*
ls -la "$OUT_DIR"/viking_hold.*
asterisk -rx "moh reload" 2>/dev/null || true
asterisk -rx "moh show classes" 2>/dev/null || true
echo "OK moh=$OUT_DIR"