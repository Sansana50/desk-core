#!/usr/bin/env bash
# 一键拉取 Sherpa-ONNX 2.0.4 Android AAR 与全套离线语音+声纹模型（Linux / macOS，带全量 7 项强制 SHA-256 校验）
# 支持缓存复用：将原始 7 个归档缓存于 android-voice/.cache/downloads，每次运行（无论是否命中缓存）
# 均对全部 7 个文件执行完整 sha256sum -c third-party-digests.sha256 校验后再解包。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
DIGEST_FILE="$ROOT/third-party-digests.sha256"
CACHE_DIR="${DESK_VOICE_CACHE_DIR:-$ROOT/.cache/downloads}"
MOD_DIR="$(mktemp -d)"
trap 'rm -rf "$MOD_DIR"' EXIT

mkdir -p "$CACHE_DIR" "$MOD_DIR" "$ROOT/app/libs" \
  "$ROOT/app/src/main/assets/models"/{kws,kws_en,vad,speaker,asr,tts}

download_if_missing() {
  local name="$1"
  local url="$2"
  if [ ! -f "$CACHE_DIR/$name" ]; then
    curl -fSL -o "$CACHE_DIR/$name" "$url"
  fi
}

download_if_missing "sherpa-onnx-2.0.4.aar" \
  "https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.4/sherpa-onnx-2.0.4.aar"
download_if_missing "kws-zh-en-3M.tar.bz2" \
  "https://github.com/k2-fsa/sherpa-onnx/releases/download/kws-models/sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20.tar.bz2"
download_if_missing "kws-gigaspeech-3.3M.tar.bz2" \
  "https://github.com/k2-fsa/sherpa-onnx/releases/download/kws-models/sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01.tar.bz2"
download_if_missing "silero_vad.int8.onnx" \
  "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.int8.onnx"
download_if_missing "campplus.onnx" \
  "https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx"
download_if_missing "paraformer-zh-small.tar.bz2" \
  "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-paraformer-zh-small-2024-03-09.tar.bz2"
download_if_missing "vits-zh-aishell3.tar.bz2" \
  "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-icefall-zh-aishell3.tar.bz2"

# 无论缓存是否命中，强制对全部 7 个外部构建输入执行完整 SHA-256 摘要校验
if command -v sha256sum >/dev/null 2>&1; then
  (cd "$CACHE_DIR" && sha256sum -c "$DIGEST_FILE")
else
  (cd "$CACHE_DIR" && shasum -a 256 -c "$DIGEST_FILE")
fi

tar -xjf "$CACHE_DIR/kws-zh-en-3M.tar.bz2" -C "$MOD_DIR"
tar -xjf "$CACHE_DIR/kws-gigaspeech-3.3M.tar.bz2" -C "$MOD_DIR"
tar -xjf "$CACHE_DIR/paraformer-zh-small.tar.bz2" -C "$MOD_DIR"
tar -xjf "$CACHE_DIR/vits-zh-aishell3.tar.bz2" -C "$MOD_DIR"

cp "$CACHE_DIR/sherpa-onnx-2.0.4.aar" "$ROOT/app/libs/sherpa-onnx-2.0.4.aar"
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

cp "$CACHE_DIR/silero_vad.int8.onnx" "$ROOT/app/src/main/assets/models/vad/silero_vad.int8.onnx"
cp "$CACHE_DIR/campplus.onnx" "$ROOT/app/src/main/assets/models/speaker/campplus.onnx"

ASR="$MOD_DIR/sherpa-onnx-paraformer-zh-small-2024-03-09"
cp "$ASR/model.int8.onnx" "$ROOT/app/src/main/assets/models/asr/model.int8.onnx"
cp "$ASR/tokens.txt" "$ROOT/app/src/main/assets/models/asr/tokens.txt"

TTS="$MOD_DIR/vits-icefall-zh-aishell3"
for f in model.onnx lexicon.txt tokens.txt date.fst number.fst phone.fst new_heteronym.fst; do
  cp "$TTS/$f" "$ROOT/app/src/main/assets/models/tts/$f"
done

echo "[OK] All 7 Sherpa-ONNX inputs verified via SHA-256 and extracted cleanly."
