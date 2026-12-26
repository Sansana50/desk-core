package com.deskcore.voice

import android.content.res.AssetManager
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import android.util.Log
import com.k2fsa.sherpa.onnx.FeatureConfig
import com.k2fsa.sherpa.onnx.KeywordSpotter
import com.k2fsa.sherpa.onnx.KeywordSpotterConfig
import com.k2fsa.sherpa.onnx.OfflineModelConfig
import com.k2fsa.sherpa.onnx.OfflineParaformerModelConfig
import com.k2fsa.sherpa.onnx.OfflineRecognizer
import com.k2fsa.sherpa.onnx.OfflineRecognizerConfig
import com.k2fsa.sherpa.onnx.OfflineTts
import com.k2fsa.sherpa.onnx.OfflineTtsConfig
import com.k2fsa.sherpa.onnx.OfflineTtsModelConfig
import com.k2fsa.sherpa.onnx.OfflineTtsVitsModelConfig
import com.k2fsa.sherpa.onnx.OnlineModelConfig
import com.k2fsa.sherpa.onnx.OnlineRecognizer
import com.k2fsa.sherpa.onnx.OnlineRecognizerConfig
import com.k2fsa.sherpa.onnx.OnlineStream
import com.k2fsa.sherpa.onnx.OnlineTransducerModelConfig
import com.k2fsa.sherpa.onnx.SileroVadModelConfig
import com.k2fsa.sherpa.onnx.SpeakerEmbeddingExtractor
import com.k2fsa.sherpa.onnx.SpeakerEmbeddingExtractorConfig
import com.k2fsa.sherpa.onnx.Vad
import com.k2fsa.sherpa.onnx.VadModelConfig
import java.io.File
import java.io.FileOutputStream
import kotlin.math.PI
import kotlin.math.min
import kotlin.math.sin

/**
 * 全离线中文语音引擎：
 *   1) KWS 自定义中文唤醒词（支持运行时热更新 keywords.txt，单线程低功耗）
 *   2) Silero VAD 静音断句
 *   3) 3D-Speaker CAM++ 离线中文声纹（192 维说话人向量提取）
 *   4) Paraformer int8 离线中文识别
 *   5) VITS 离线中文女声播报
 */
class VoiceEngine(private val assets: AssetManager, private val filesDir: File) {
    companion object {
        private const val TAG = "DeskVoiceEngine"
        const val SAMPLE_RATE = 16000
        private const val KWS_MODEL_VERSION = "zh-en-3M-2025-12-20"
    }

    private val kwsLock = Any()
    private var kws: KeywordSpotter? = null
    private var kwsStream: OnlineStream? = null
    private var vad: Vad? = null
    private var speakerExtractor: SpeakerEmbeddingExtractor? = null
    private var asr: OfflineRecognizer? = null
    private var tts: OfflineTts? = null

    @Volatile
    var isReady = false
        private set

    @Volatile
    var speakerReady = false
        private set

    @Volatile
    private var cancelSpeech = false

    @Volatile
    private var activeTrack: AudioTrack? = null

    fun resetSpeechCancel() {
        cancelSpeech = false
    }

    /**
     * 立即打断当前语音合成或正在播放的 AudioTrack（~40ms 内静音退场）
     */
    fun stopSpeaking() {
        cancelSpeech = true
        val t = activeTrack
        if (t != null) {
            try {
                if (t.playState == AudioTrack.PLAYSTATE_PLAYING) {
                    t.pause()
                    t.flush()
                    t.stop()
                }
            } catch (_: Exception) {}
        }
    }

    private fun ensureKwsDir(): File {
        val kwsDir = File(filesDir, "kws")
        if (!kwsDir.exists()) kwsDir.mkdirs()
        val verFile = File(kwsDir, ".model_ver")
        val needRefresh = !verFile.exists() || runCatching { verFile.readText(Charsets.UTF_8).trim() }.getOrDefault("") != KWS_MODEL_VERSION
        val files = listOf("encoder.onnx", "decoder.onnx", "joiner.onnx", "tokens.txt")
        for (name in files) {
            val dst = File(kwsDir, name)
            if (needRefresh || !dst.exists() || dst.length() < 100) {
                assets.open("models/kws/$name").use { inp ->
                    FileOutputStream(dst).use { out -> inp.copyTo(out) }
                }
            }
        }
        if (needRefresh) {
            verFile.writeText(KWS_MODEL_VERSION, Charsets.UTF_8)
            Log.i(TAG, "Updated on-disk KWS model assets to $KWS_MODEL_VERSION")
        }
        return kwsDir
    }

    /**
     * 热重载 KWS 唤醒词（0.4s 完成，无需重新加载 VAD / 声纹 / ASR / TTS）
     */
    fun reloadKeywords(keywordsFileContent: String, keywordsThreshold: Float) {
        val kwsDir = ensureKwsDir()
        val kwFile = File(kwsDir, "keywords.txt")
        val content = keywordsFileContent.trim().ifEmpty {
            assets.open("models/kws/keywords.txt").bufferedReader(Charsets.UTF_8).use { it.readText().trim() }
        }
        kwFile.writeText(content + "\n", Charsets.UTF_8)

        val kwsCfg = KeywordSpotterConfig(
            featConfig = FeatureConfig(sampleRate = SAMPLE_RATE, featureDim = 80),
            modelConfig = OnlineModelConfig(
                transducer = OnlineTransducerModelConfig(
                    encoder = File(kwsDir, "encoder.onnx").absolutePath,
                    decoder = File(kwsDir, "decoder.onnx").absolutePath,
                    joiner = File(kwsDir, "joiner.onnx").absolutePath
                ),
                tokens = File(kwsDir, "tokens.txt").absolutePath,
                numThreads = 1,
                debug = false,
                provider = "cpu"
            ),
            maxActivePaths = 4,
            keywordsFile = kwFile.absolutePath,
            keywordsScore = 1.6f,
            keywordsThreshold = keywordsThreshold.coerceIn(0.10f, 0.70f),
            numTrailingBlanks = 1
        )

        val nextKws = KeywordSpotter(assetManager = null, config = kwsCfg)
        val nextStream = nextKws.createStream()
        synchronized(kwsLock) {
            try { kwsStream?.release() } catch (_: Exception) {}
            try { kws?.release() } catch (_: Exception) {}
            kws = nextKws
            kwsStream = nextStream
        }
        Log.i(TAG, "KWS hot-reloaded with ${content.lines().size} keyword(s), threshold=$keywordsThreshold")
    }

    fun initAll(
        keywordsFileContent: String,
        keywordsThreshold: Float = 0.25f,
        onProgress: (String) -> Unit = {}
    ) {
        release()
        onProgress("正在加载离线唤醒模型（支持自定义中文唤醒词）...")
        reloadKeywords(keywordsFileContent, keywordsThreshold)

        onProgress("正在加载静音检测模型 (Silero VAD)...")
        val vadCfg = VadModelConfig(
            sileroVadModelConfig = SileroVadModelConfig(
                model = "models/vad/silero_vad.int8.onnx",
                threshold = 0.45f,
                minSilenceDuration = 0.80f,
                minSpeechDuration = 0.20f,
                windowSize = 512,
                maxSpeechDuration = 8.0f
            ),
            sampleRate = SAMPLE_RATE,
            numThreads = 1,
            provider = "cpu",
            debug = false
        )
        vad = Vad(assetManager = assets, config = vadCfg)

        onProgress("正在加载离线声纹模型 (3D-Speaker CAM++)...")
        try {
            val spkCfg = SpeakerEmbeddingExtractorConfig(
                model = "models/speaker/campplus.onnx",
                numThreads = 1,
                debug = false,
                provider = "cpu"
            )
            speakerExtractor = SpeakerEmbeddingExtractor(assetManager = assets, config = spkCfg)
            speakerReady = true
            Log.i(TAG, "Speaker CAM++ ready, dim=${speakerExtractor!!.dim()}")
        } catch (e: Exception) {
            speakerReady = false
            Log.w(TAG, "Speaker model init skipped: ${e.message}")
        }

        onProgress("正在加载离线中文识别模型 (Paraformer)...")
        val asrCfg = OfflineRecognizerConfig(
            featConfig = FeatureConfig(sampleRate = SAMPLE_RATE, featureDim = 80),
            modelConfig = OfflineModelConfig(
                paraformer = OfflineParaformerModelConfig(
                    model = "models/asr/model.int8.onnx"
                ),
                tokens = "models/asr/tokens.txt",
                numThreads = 2,
                debug = false,
                provider = "cpu"
            ),
            decodingMethod = "greedy_search"
        )
        asr = OfflineRecognizer(assetManager = assets, config = asrCfg)

        onProgress("正在加载离线中文女声播报 (VITS)...")
        val ttsCfg = OfflineTtsConfig(
            model = OfflineTtsModelConfig(
                vits = OfflineTtsVitsModelConfig(
                    model = "models/tts/model.onnx",
                    lexicon = "models/tts/lexicon.txt",
                    tokens = "models/tts/tokens.txt"
                ),
                numThreads = 2,
                debug = false,
                provider = "cpu"
            ),
            ruleFsts = "models/tts/phone.fst,models/tts/date.fst,models/tts/number.fst,models/tts/new_heteronym.fst",
            maxNumSentences = 2,
            silenceScale = 0.2f
        )
        tts = OfflineTts(assetManager = assets, config = ttsCfg)

        isReady = true
        onProgress(if (speakerReady) "全部 5 套离线语音与声纹引擎就绪" else "离线语音引擎就绪（未检测到声纹模型）")
        Log.i(TAG, "All offline models initialized successfully (speakerReady=$speakerReady)")
    }

    /**
     * 送入 16kHz 音频帧检测唤醒词，命中则返回唤醒词文本（如 "小七小七"）
     */
    fun feedKws(samples: FloatArray): String? {
        synchronized(kwsLock) {
            val spotter = kws ?: return null
            val stream = kwsStream ?: return null
            stream.acceptWaveform(samples, SAMPLE_RATE)
            while (spotter.isReady(stream)) {
                spotter.decode(stream)
            }
            val kw = spotter.getResult(stream).keyword.trim()
            if (kw.isNotEmpty()) {
                spotter.reset(stream)
                return kw
            }
            return null
        }
    }

    fun resetKws() {
        synchronized(kwsLock) {
            val spotter = kws ?: return
            val stream = kwsStream ?: return
            spotter.reset(stream)
        }
    }

    /**
     * 声学校准：直接复用当前 KWS 双语 Zipformer 模型对用户亲口念出的唤醒词做贪心解码，
     * 精确还原神经网络实际听到的音素序列（0 额外模型体积、用完立即释放内存）
     */
    fun extractKwsTokens(samples: FloatArray): List<String> {
        if (samples.size < SAMPLE_RATE / 4) return emptyList()
        val kwsDir = ensureKwsDir()
        val cfg = OnlineRecognizerConfig(
            featConfig = FeatureConfig(sampleRate = SAMPLE_RATE, featureDim = 80),
            modelConfig = OnlineModelConfig(
                transducer = OnlineTransducerModelConfig(
                    encoder = File(kwsDir, "encoder.onnx").absolutePath,
                    decoder = File(kwsDir, "decoder.onnx").absolutePath,
                    joiner = File(kwsDir, "joiner.onnx").absolutePath
                ),
                tokens = File(kwsDir, "tokens.txt").absolutePath,
                numThreads = 2,
                debug = false,
                provider = "cpu"
            ),
            decodingMethod = "greedy_search"
        )
        var rec: OnlineRecognizer? = null
        var stream: OnlineStream? = null
        return try {
            rec = OnlineRecognizer(assetManager = null, config = cfg)
            stream = rec.createStream()
            // 前后补齐静音确保 chunk-16 右上下文吐出最后一个音素
            val leadPad = FloatArray((SAMPLE_RATE * 0.35f).toInt())
            val trailPad = FloatArray((SAMPLE_RATE * 0.90f).toInt())
            val padded = FloatArray(leadPad.size + samples.size + trailPad.size)
            System.arraycopy(samples, 0, padded, leadPad.size, samples.size)
            stream.acceptWaveform(padded, SAMPLE_RATE)
            stream.inputFinished()
            while (rec.isReady(stream)) {
                rec.decode(stream)
            }
            rec.getResult(stream).tokens.map { it.trim() }.filter { it.isNotEmpty() && !it.startsWith("<") }
        } catch (e: Exception) {
            Log.e(TAG, "extractKwsTokens failed: ${e.message}", e)
            emptyList()
        } finally {
            try { stream?.release() } catch (_: Exception) {}
            try { rec?.release() } catch (_: Exception) {}
        }
    }

    /**
     * 用当前已加载的 KWS 对一段录制的音频做离线回放自测（校准完成后立即验证能否命中）
     */
    fun verifyKwsHitsSamples(samples: FloatArray): String? {
        synchronized(kwsLock) {
            val spotter = kws ?: return null
            val tmp = spotter.createStream()
            return try {
                val leadPad = FloatArray((SAMPLE_RATE * 0.35f).toInt())
                val trailPad = FloatArray((SAMPLE_RATE * 0.95f).toInt())
                val padded = FloatArray(leadPad.size + samples.size + trailPad.size)
                System.arraycopy(samples, 0, padded, leadPad.size, samples.size)
                var pos = 0
                val step = 2048
                while (pos < padded.size) {
                    val end = minOf(padded.size, pos + step)
                    tmp.acceptWaveform(padded.copyOfRange(pos, end), SAMPLE_RATE)
                    while (spotter.isReady(tmp)) {
                        spotter.decode(tmp)
                    }
                    val hit = spotter.getResult(tmp).keyword.trim()
                    if (hit.isNotEmpty()) return hit
                    pos = end
                }
                null
            } catch (_: Exception) {
                null
            } finally {
                try { tmp.release() } catch (_: Exception) {}
            }
        }
    }

    fun resetVad() {
        vad?.clear()
        vad?.reset()
    }

    fun acceptVadChunk(chunk512: FloatArray): Boolean {
        val v = vad ?: return false
        v.acceptWaveform(chunk512)
        return v.isSpeechDetected()
    }

    fun popVadSegment(): FloatArray? {
        val v = vad ?: return null
        if (v.empty()) return null
        val seg = v.front()
        v.pop()
        return seg.samples
    }

    fun flushVad(): FloatArray? {
        val v = vad ?: return null
        v.flush()
        if (v.empty()) return null
        val all = ArrayList<Float>()
        while (!v.empty()) {
            val s = v.front().samples
            v.pop()
            for (x in s) all.add(x)
        }
        if (all.isEmpty()) return null
        return FloatArray(all.size) { all[it] }
    }

    /**
     * 提取 192 维离线声纹特征向量（仅在唤醒后或声纹录入时调用，待机 0 消耗）
     */
    fun extractSpeakerEmbedding(samples: FloatArray): FloatArray? {
        val ext = speakerExtractor ?: return null
        if (samples.size < (SAMPLE_RATE * 45) / 100) return null
        val stream = ext.createStream()
        return try {
            stream.acceptWaveform(samples, SAMPLE_RATE)
            stream.inputFinished()
            if (!ext.isReady(stream)) return null
            val raw = ext.compute(stream)
            if (raw.isEmpty()) null else VoiceprintStore.l2Normalize(raw)
        } catch (e: Exception) {
            Log.e(TAG, "Speaker embedding error: ${e.message}")
            null
        } finally {
            stream.release()
        }
    }

    /**
     * 离线中文识别（Paraformer int8）
     */
    fun transcribeOffline(samples: FloatArray): String {
        val rec = asr ?: return ""
        if (samples.size < SAMPLE_RATE / 5) return ""
        val stream = rec.createStream()
        return try {
            stream.acceptWaveform(samples, SAMPLE_RATE)
            rec.decode(stream)
            rec.getResult(stream).text.trim()
        } finally {
            stream.release()
        }
    }

    /**
     * 离线中文语音合成并通过平板扬声器同步播放（支持 stopSpeaking() 40ms 内随时打断）
     */
    fun speakBlocking(text: String, speakerId: Int = 10, speed: Float = 1.08f) {
        val engine = tts ?: return
        val clean = text.trim()
        if (clean.isEmpty() || cancelSpeech) return
        try {
            val audio = engine.generate(text = clean, sid = speakerId, speed = speed)
            if (cancelSpeech) return
            if (audio.samples.isNotEmpty()) {
                playFloatPcm(audio.samples, audio.sampleRate)
            }
        } catch (e: Exception) {
            Log.e(TAG, "TTS speak error: ${e.message}", e)
        }
    }

    /**
     * 播放轻快双音提示音（无需外部音频文件）
     */
    fun playChime(rising: Boolean = true) {
        val sr = 16000
        val freqs = if (rising) doubleArrayOf(784.0, 1174.66) else doubleArrayOf(659.25)
        val noteLen = (sr * 0.085).toInt()
        val pcm = FloatArray(noteLen * freqs.size)
        for (idx in freqs.indices) {
            val f = freqs[idx]
            val offset = idx * noteLen
            for (i in 0 until noteLen) {
                val t = i.toDouble() / sr
                val env = min(1.0, i / 120.0) * (1.0 - i.toDouble() / noteLen)
                pcm[offset + i] = (sin(2.0 * PI * f * t) * env * 0.35).toFloat()
            }
        }
        playFloatPcm(pcm, sr)
    }

    private fun playFloatPcm(samples: FloatArray, sampleRate: Int) {
        val shorts = ShortArray(samples.size) { i ->
            val v = (samples[i] * 32767f).coerceIn(-32768f, 32767f)
            v.toInt().toShort()
        }
        val minBuf = AudioTrack.getMinBufferSize(
            sampleRate,
            AudioFormat.CHANNEL_OUT_MONO,
            AudioFormat.ENCODING_PCM_16BIT
        )
        val bufBytes = maxOf(minBuf, shorts.size * 2)
        val track = AudioTrack.Builder()
            .setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_ASSISTANT)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build()
            )
            .setAudioFormat(
                AudioFormat.Builder()
                    .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                    .setSampleRate(sampleRate)
                    .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                    .build()
            )
            .setBufferSizeInBytes(bufBytes)
            .setTransferMode(AudioTrack.MODE_STATIC)
            .build()
        try {
            activeTrack = track
            if (cancelSpeech) return
            track.write(shorts, 0, shorts.size)
            track.play()
            val endAt = System.currentTimeMillis() + (samples.size * 1000L / sampleRate) + 100L
            while (System.currentTimeMillis() < endAt && !cancelSpeech) {
                Thread.sleep(40L)
            }
            try {
                if (track.playState == AudioTrack.PLAYSTATE_PLAYING) {
                    track.pause()
                    track.flush()
                }
                track.stop()
            } catch (_: Exception) {}
        } catch (e: Exception) {
            Log.e(TAG, "AudioTrack play error: ${e.message}")
        } finally {
            if (activeTrack === track) activeTrack = null
            track.release()
        }
    }

    fun release() {
        isReady = false
        speakerReady = false
        synchronized(kwsLock) {
            try { kwsStream?.release() } catch (_: Exception) {}
            try { kws?.release() } catch (_: Exception) {}
            kwsStream = null
            kws = null
        }
        try { vad?.release() } catch (_: Exception) {}
        try { speakerExtractor?.release() } catch (_: Exception) {}
        try { asr?.release() } catch (_: Exception) {}
        try { tts?.release() } catch (_: Exception) {}
        vad = null
        speakerExtractor = null
        asr = null
        tts = null
    }
}
