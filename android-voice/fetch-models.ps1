# 一键拉取 Sherpa-ONNX 2.0.4 Android AAR 与全套离线中文语音+声纹模型（带强制 SHA-256 完整性校验）
param(
    [string]$Proxy = ''
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$digestFile = Join-Path $root 'third-party-digests.sha256'
if (-not (Test-Path $digestFile)) { throw "Missing digest manifest: $digestFile" }

$expectedDigests = @{}
foreach ($line in Get-Content $digestFile) {
    $trim = $line.Trim()
    if (-not $trim -or $trim.StartsWith('#')) { continue }
    $parts = $trim -split '\s+', 2
    if ($parts.Length -eq 2) { $expectedDigests[$parts[1].Trim()] = $parts[0].Trim().ToLower() }
}

$tmp = Join-Path $env:TEMP 'desk-voice-models'
$mod = Join-Path $tmp 'extracted'
New-Item -ItemType Directory -Force -Path $tmp, $mod, "$root\app\libs", "$root\app\src\main\assets\models\kws", "$root\app\src\main\assets\models\kws_en", "$root\app\src\main\assets\models\vad", "$root\app\src\main\assets\models\speaker", "$root\app\src\main\assets\models\asr", "$root\app\src\main\assets\models\tts" | Out-Null

$curlExtra = @()
if ($Proxy) { $curlExtra = @('--proxy', $Proxy) }

$downloads = @(
    @{ name = 'sherpa-onnx-2.0.4.aar'; url = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.4/sherpa-onnx-2.0.4.aar' },
    @{ name = 'kws-zh-en-3M.tar.bz2'; url = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/kws-models/sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20.tar.bz2' },
    @{ name = 'kws-gigaspeech-3.3M.tar.bz2'; url = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/kws-models/sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01.tar.bz2' },
    @{ name = 'silero_vad.int8.onnx'; url = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.int8.onnx' },
    @{ name = 'campplus.onnx'; url = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx' },
    @{ name = 'paraformer-zh-small.tar.bz2'; url = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-paraformer-zh-small-2024-03-09.tar.bz2' },
    @{ name = 'vits-zh-aishell3.tar.bz2'; url = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-icefall-zh-aishell3.tar.bz2' }
)

foreach ($d in $downloads) {
    $dst = Join-Path $tmp $d.name
    if (-not (Test-Path $dst)) {
        Write-Host "Downloading $($d.name) ..."
        & curl.exe -fSL @curlExtra -o $dst $d.url
        if ($LASTEXITCODE -ne 0) { throw "Download failed for $($d.name)" }
    }
    $exp = $expectedDigests[$d.name]
    if (-not $exp) { throw "Missing expected SHA-256 entry for $($d.name)" }
    $actual = (Get-FileHash -Path $dst -Algorithm SHA256).Hash.ToLower()
    if ($actual -ne $exp) {
        Remove-Item -Force $dst -ErrorAction SilentlyContinue
        throw "SHA-256 mismatch for $($d.name)! expected=$exp actual=$actual"
    }
    Write-Host "[SHA256 OK] $($d.name)"
}

tar.exe -xjf "$tmp\kws-zh-en-3M.tar.bz2" -C $mod
tar.exe -xjf "$tmp\kws-gigaspeech-3.3M.tar.bz2" -C $mod
tar.exe -xjf "$tmp\paraformer-zh-small.tar.bz2" -C $mod
tar.exe -xjf "$tmp\vits-zh-aishell3.tar.bz2" -C $mod

Copy-Item "$tmp\sherpa-onnx-2.0.4.aar" "$root\app\libs\sherpa-onnx-2.0.4.aar" -Force
$kws = "$mod\sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20"
Copy-Item "$kws\encoder-epoch-13-avg-2-chunk-16-left-64.int8.onnx" "$root\app\src\main\assets\models\kws\encoder.onnx" -Force
Copy-Item "$kws\decoder-epoch-13-avg-2-chunk-16-left-64.onnx" "$root\app\src\main\assets\models\kws\decoder.onnx" -Force
Copy-Item "$kws\joiner-epoch-13-avg-2-chunk-16-left-64.int8.onnx" "$root\app\src\main\assets\models\kws\joiner.onnx" -Force
Copy-Item "$kws\tokens.txt" "$root\app\src\main\assets\models\kws\tokens.txt" -Force
Copy-Item "$kws\en.phone" "$root\app\src\main\assets\models\kws\en.phone" -Force
$kwsEn = "$mod\sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01"
Copy-Item "$kwsEn\encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx" "$root\app\src\main\assets\models\kws_en\encoder.onnx" -Force
Copy-Item "$kwsEn\decoder-epoch-12-avg-2-chunk-16-left-64.onnx" "$root\app\src\main\assets\models\kws_en\decoder.onnx" -Force
Copy-Item "$kwsEn\joiner-epoch-12-avg-2-chunk-16-left-64.int8.onnx" "$root\app\src\main\assets\models\kws_en\joiner.onnx" -Force
Copy-Item "$kwsEn\tokens.txt" "$root\app\src\main\assets\models\kws_en\tokens.txt" -Force
Copy-Item "$tmp\silero_vad.int8.onnx" "$root\app\src\main\assets\models\vad\silero_vad.int8.onnx" -Force
Copy-Item "$tmp\campplus.onnx" "$root\app\src\main\assets\models\speaker\campplus.onnx" -Force
$asr = "$mod\sherpa-onnx-paraformer-zh-small-2024-03-09"
Copy-Item "$asr\model.int8.onnx" "$root\app\src\main\assets\models\asr\model.int8.onnx" -Force
Copy-Item "$asr\tokens.txt" "$root\app\src\main\assets\models\asr\tokens.txt" -Force
$tts = "$mod\vits-icefall-zh-aishell3"
foreach ($f in @('model.onnx','lexicon.txt','tokens.txt','date.fst','number.fst','phone.fst','new_heteronym.fst')) {
    Copy-Item "$tts\$f" "$root\app\src\main\assets\models\tts\$f" -Force
}

Write-Host "[OK] 全部 7 项模型/AAR 已通过 SHA-256 校验并就绪，运行 .\gradlew.bat :app:assembleRelease 即可编译 APK。"
