#!/usr/bin/env bash
# 一键拉取 Sherpa-ONNX 2.0.4 Android AAR 与全套离线语音+声纹模型（Linux / macOS，带强制 SHA-256 校验）
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
DIGEST_FILE="$ROOT/third-party-digests.sha256"
TMP_DIR="$(mktemp -d)"
MOD_DIR="$TMP_DIR/extracted"
trap 'rm -rf "$TMP_DIR"' EXIT

mkdir -p "$MOD_DIR" "$ROOT/app/libs" \
  "$ROOT/app/src/main/assets/models"/{kws,kws_en,vad,speaker,asr,tts}

curl -fSL -o "$TMP_DIR/sherpa-onnx-2.0.4.aar" \
  "https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.4/sherpa-onnx-2.0.4.aar"
curl -fSL -o "$TMP_DIR/kws-zh-en-3M.tar.bz2" \
  "https://github.com/k2-fsa/sherpa-onnx/releases/download/kws-models/sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20.tar.bz2"
curl -fSL -o "$TMP_DIR/kws-gigaspeech-3.3M.tar.bz2" \
  "https://github.com/k2-fsa/sherpa-onnx/releases/download/kws-models/sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01.tar.bz2"
curl -fSL -o "$TMP_DIR/silero_vad.int8.onnx" \
  "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.int8.onnx"
curl -fSL -o "$TMP_DIR/campplus.onnx" \
  "https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx"
curl -fSL -o "$TMP_DIR/paraformer-zh-small.tar.bz2" \
  "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-paraformer-zh-small-2024-03-09.tar.bz2"
curl -fSL -o "$TMP_DIR/vits-zh-aishell3.tar.bz2" \
  "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-icefall-zh-aishell3.tar.bz2"

if command -v sha256sum >/dev/null 2>&1; then
  (cd "$TMP_DIR" && sha256sum -c "$DIGEST_FILE")
else
  (cd "$TMP_DIR" && shasum -a 256 -c "$DIGEST_FILE")
fi

tar -xjf "$TMP_DIR/kws-zh-en-3M.tar.bz2" -C "$MOD_DIR"
tar -xjf "$TMP_DIR/kws-gigaspeech-3.3M.tar.bz2" -C "$MOD_DIR"
tar -xjf "$TMP_DIR/paraformer-zh-small.tar.bz2" -C "$MOD_DIR"
tar -xjf "$TMP_DIR/vits-zh-aishell3.tar.bz2" -C "$MOD_DIR"

cp "$TMP_DIR/sherpa-onnx-2.0.4.aar" "$ROOT/app/libs/sherpa-onnx-2.0.4.aar"
KWS="$MOD_DIR/sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20"
cp "$KWS/encoder-epoch-13-avg-2-chunk-16-left-64.int8.onnx" "$ROOT/app/src/main/assets/models/kws/encoder.onnx"
cp "$KWS/decoder-epoch-13-avg-2-chunk-16-left-64.onnx" "$ROOT/app/src/main/assets/models/kws/decoder.onnx"
cp "$KWS/joiner-epoch-13-avg-2-chunk-16-left-64.int8.onnx" "$ROOT/app/src/main/assets/models/kws/joiner.onnx"
cp "$KWS/tokens.txt" "$ROOT/app/src/main/assets/models/kws/tokens.txt"
cp "$KWS/en.phone" "$ROOT/app/src/main/assets/models/kws/en.phone"

KWS_EN="$MOD_DIR/sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01"
cp "$KWS_EN/encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx" "$ROOT/app/src/main/assets/models/kws_en/encoder.onnx"
cp "$KWS_EN/decoder-epoch-12-avg-2-chunk-16-left-64.onnx" "$ROOT/app/src/main/assets/models/kws_en/decoder.onnx"
cp "$KWS_EN/joiner-epoch-12-avg-2-chunk-16-left-64.int8.onnx" "$ROOT/app/src/main/assets/models/kws_en/joiner.onnx"
cp "$KWS_EN/tokens.txt" "$ROOT/app/src/main/assets/models/kws_en/tokens.txt"

cp "$TMP_DIR/silero_vad.int8.onnx" "$ROOT/app/src/main/assets/models/vad/silero_vad.int8.onnx"
cp "$TMP_DIR/campplus.onnx" "$ROOT/app/src/main/assets/models/speaker/campplus.onnx"

ASR="$MOD_DIR/sherpa-onnx-paraformer-zh-small-2024-03-09"
cp "$ASR/model.int8.onnx" "$ROOT/app/src/main/assets/models/asr/model.int8.onnx"
cp "$ASR/tokens.txt" "$ROOT/app/src/main/assets/models/asr/tokens.txt"

TTS="$MOD_DIR/vits-icefall-zh-aishell3"
for f in model.onnx lexicon.txt tokens.txt date.fst number.fst phone.fst new_heteronym.fst; do
  cp "$TTS/$f" "$ROOT/app/src/main/assets/models/tts/$f"
done

echo "[OK] All 7 Sherpa-ONNX inputs verified via SHA-256 and installed."
