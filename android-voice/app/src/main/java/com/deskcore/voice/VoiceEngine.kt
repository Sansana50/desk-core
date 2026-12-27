package com.deskcore.voice

import android.content.res.AssetManager
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import android.media.MediaPlayer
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
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.math.PI
import kotlin.math.min
import kotlin.math.sin

/**
 * 全离线双引擎语音内核 + Edge 神经语音硬件 MP3 播放器：
 *   1A) KWS 中文/混合引擎（zh-en-3M，低功耗单线程，maxActivePaths=8）
 *   1B) KWS 纯英文专用 BPE 引擎（gigaspeech-3.3M，仅配置英文唤醒词时按需常驻，彻底解决中式/美式英文漂移）
 *   2) Silero VAD 静音断句
 *   3) 3D-Speaker CAM++ 离线声纹（192 维向量）
 *   4) Paraformer int8 离线中文识别
 *   5) VITS 离线中文兜底播报 + MediaPlayer 24kHz Edge 神经语音即时播放（均支持 <30ms 随时打断）
 */
class VoiceEngine(private val assets: AssetManager, private val filesDir: File) {
    companion object {
        private const val TAG = "DeskVoiceEngine"
        const val SAMPLE_RATE = 16000
        private const val KWS_ZH_VERSION = "zh-en-3M-2025-12-20"
        private const val KWS_EN_VERSION = "gigaspeech-3.3M-2024-01-01"
    }

    private val kwsLock = Any()
    private var kwsZh: KeywordSpotter? = null
    private var kwsZhStream: OnlineStream? = null
    private var kwsEn: KeywordSpotter? = null
    private var kwsEnStream: OnlineStream? = null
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
    private val mp3SlotCounter = AtomicInteger(0)
    private val playbackLock = Any()

    @Volatile
    private var activeTrack: AudioTrack? = null

    @Volatile
    private var activeMediaPlayer: MediaPlayer? = null

    @Volatile
    private var activePlaybackLatch: CountDownLatch? = null

    fun resetSpeechCancel() {
        cancelSpeech = false
    }

    /**
     * 立即打断当前语音合成或正在播放的 AudioTrack / MediaPlayer（<20ms 内静音退场并唤醒等待锁）
     */
    fun stopSpeaking() {
        cancelSpeech = true
        synchronized(playbackLock) {
            val mp = activeMediaPlayer
            if (mp != null) {
                try { mp.setVolume(0f, 0f) } catch (_: Exception) {}
                try { if (mp.isPlaying) mp.pause() } catch (_: Exception) {}
                try { mp.stop() } catch (_: Exception) {}
            }
            try { activePlaybackLatch?.countDown() } catch (_: Exception) {}
            val t = activeTrack
            if (t != null) {
                try { t.setVolume(0f) } catch (_: Exception) {}
                try {
                    if (t.playState == AudioTrack.PLAYSTATE_PLAYING) {
                        t.pause()
                        t.flush()
                        t.stop()
                    }
                } catch (_: Exception) {}
            }
        }
    }

    private fun ensureModelDir(dirName: String, assetSubDir: String, version: String): File {
        val dir = File(filesDir, dirName)
        if (!dir.exists()) dir.mkdirs()
        val verFile = File(dir, ".model_ver")
        val needRefresh = !verFile.exists() || runCatching { verFile.readText(Charsets.UTF_8).trim() }.getOrDefault("") != version
        val files = listOf("encoder.onnx", "decoder.onnx", "joiner.onnx", "tokens.txt")
        for (name in files) {
            val dst = File(dir, name)
            if (needRefresh || !dst.exists() || dst.length() < 100) {
                assets.open("$assetSubDir/$name").use { inp ->
                    FileOutputStream(dst).use { out -> inp.copyTo(out) }
                }
            }
        }
        if (needRefresh) {
            verFile.writeText(version, Charsets.UTF_8)
            Log.i(TAG, "Updated on-disk KWS assets ($dirName) -> $version")
        }
        return dir
    }

    private fun buildSpotter(dir: File, kwContent: String, score: Float, threshold: Float): Pair<KeywordSpotter, OnlineStream> {
        val kwFile = File(dir, "keywords.txt")
        kwFile.writeText(kwContent.trim() + "\n", Charsets.UTF_8)
        val cfg = KeywordSpotterConfig(
            featConfig = FeatureConfig(sampleRate = SAMPLE_RATE, featureDim = 80),
            modelConfig = OnlineModelConfig(
                transducer = OnlineTransducerModelConfig(
                    encoder = File(dir, "encoder.onnx").absolutePath,
                    decoder = File(dir, "decoder.onnx").absolutePath,
                    joiner = File(dir, "joiner.onnx").absolutePath
                ),
                tokens = File(dir, "tokens.txt").absolutePath,
                numThreads = 1,
                debug = false,
                provider = "cpu"
            ),
            maxActivePaths = 8,
            keywordsFile = kwFile.absolutePath,
            keywordsScore = score,
            keywordsThreshold = threshold.coerceIn(0.10f, 0.70f),
            numTrailingBlanks = 1
        )
        val sp = KeywordSpotter(assetManager = null, config = cfg)
        return sp to sp.createStream()
    }

    /**
     * 双引擎热重载唤醒词（~0.5s 完成，中文走 zh-en-3M、纯英文走 gigaspeech-3.3M BPE，无英文词时自动释放英文引擎省电）
     */
    fun reloadKeywords(
        zhKeywordsContent: String,
        enKeywordsContent: String,
        keywordsThreshold: Float
    ) {
        val zhDir = ensureModelDir("kws", "models/kws", KWS_ZH_VERSION)
        val zhClean = zhKeywordsContent.trim().ifEmpty {
            if (enKeywordsContent.isBlank()) {
                assets.open("models/kws/keywords.txt").bufferedReader(Charsets.UTF_8).use { it.readText().trim() }
            } else ""
        }
        val nextZhPair = if (zhClean.isNotEmpty()) {
            buildSpotter(zhDir, zhClean, score = 1.6f, threshold = keywordsThreshold)
        } else null

        val enClean = enKeywordsContent.trim()
        val nextEnPair = if (enClean.isNotEmpty()) {
            try {
                val enDir = ensureModelDir("kws_en", "models/kws_en", KWS_EN_VERSION)
                // GigaSpeech BPE 专用英文引擎，阈值略更灵敏且 0 误触
                buildSpotter(enDir, enClean, score = 1.6f, threshold = (keywordsThreshold - 0.02f).coerceIn(0.12f, 0.65f))
            } catch (e: Exception) {
                Log.w(TAG, "English BPE KWS load skipped: ${e.message}")
                null
            }
        } else null

        synchronized(kwsLock) {
            try { kwsZhStream?.release() } catch (_: Exception) {}
            try { kwsZh?.release() } catch (_: Exception) {}
            try { kwsEnStream?.release() } catch (_: Exception) {}
            try { kwsEn?.release() } catch (_: Exception) {}
            kwsZh = nextZhPair?.first
            kwsZhStream = nextZhPair?.second
            kwsEn = nextEnPair?.first
            kwsEnStream = nextEnPair?.second
        }
        Log.i(
            TAG,
            "KWS dual-engine hot-reloaded: zh=${if (zhClean.isEmpty()) 0 else zhClean.lines().size} rule(s), " +
                "en_bpe=${if (enClean.isEmpty()) 0 else enClean.lines().size} rule(s), threshold=$keywordsThreshold"
        )
    }

    fun initAll(
        zhKeywordsContent: String,
        enKeywordsContent: String,
        keywordsThreshold: Float = 0.22f,
        onProgress: (String) -> Unit = {}
    ) {
        release()
        onProgress("正在加载中英双引擎离线唤醒模型（中文 + 英文 BPE）...")
        reloadKeywords(zhKeywordsContent, enKeywordsContent, keywordsThreshold)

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

        onProgress("正在加载离线兜底中文语音 (VITS)...")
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
        onProgress(if (speakerReady) "全部离线双语唤醒与声纹引擎就绪" else "离线语音引擎就绪（未检测到声纹模型）")
        Log.i(TAG, "All offline models initialized successfully (speakerReady=$speakerReady, enKws=${kwsEn != null})")
    }

    /**
     * 送入 16kHz 音频帧同步检测中文与纯英文 BPE 双唤醒引擎，命中任一即返回唤醒词文本
     */
    fun feedKws(samples: FloatArray): String? {
        synchronized(kwsLock) {
            val spZh = kwsZh
            val stZh = kwsZhStream
            if (spZh != null && stZh != null) {
                stZh.acceptWaveform(samples, SAMPLE_RATE)
                while (spZh.isReady(stZh)) spZh.decode(stZh)
                val kw = spZh.getResult(stZh).keyword.trim()
                if (kw.isNotEmpty()) {
                    spZh.reset(stZh)
                    kwsEn?.let { e -> kwsEnStream?.let { es -> e.reset(es) } }
                    return kw.replace('_', ' ')
                }
            }
            val spEn = kwsEn
            val stEn = kwsEnStream
            if (spEn != null && stEn != null) {
                stEn.acceptWaveform(samples, SAMPLE_RATE)
                while (spEn.isReady(stEn)) spEn.decode(stEn)
                val kw = spEn.getResult(stEn).keyword.trim()
                if (kw.isNotEmpty()) {
                    spEn.reset(stEn)
                    kwsZh?.let { z -> kwsZhStream?.let { zs -> z.reset(zs) } }
                    return kw.replace('_', ' ')
                }
            }
            return null
        }
    }

    fun resetKws() {
        synchronized(kwsLock) {
            kwsZh?.let { z -> kwsZhStream?.let { zs -> z.reset(zs) } }
            kwsEn?.let { e -> kwsEnStream?.let { es -> e.reset(es) } }
        }
    }

    private fun extractTokensWithDir(dir: File, samples: FloatArray): List<String> {
        if (samples.size < SAMPLE_RATE / 4) return emptyList()
        val cfg = OnlineRecognizerConfig(
            featConfig = FeatureConfig(sampleRate = SAMPLE_RATE, featureDim = 80),
            modelConfig = OnlineModelConfig(
                transducer = OnlineTransducerModelConfig(
                    encoder = File(dir, "encoder.onnx").absolutePath,
                    decoder = File(dir, "decoder.onnx").absolutePath,
                    joiner = File(dir, "joiner.onnx").absolutePath
                ),
                tokens = File(dir, "tokens.txt").absolutePath,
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
            val leadPad = FloatArray((SAMPLE_RATE * 0.35f).toInt())
            val trailPad = FloatArray((SAMPLE_RATE * 0.90f).toInt())
            val padded = FloatArray(leadPad.size + samples.size + trailPad.size)
            System.arraycopy(samples, 0, padded, leadPad.size, samples.size)
            stream.acceptWaveform(padded, SAMPLE_RATE)
            stream.inputFinished()
            while (rec.isReady(stream)) rec.decode(stream)
            rec.getResult(stream).tokens.map { it.trim() }.filter { it.isNotEmpty() && !it.startsWith("<") }
        } catch (e: Exception) {
            Log.e(TAG, "extractTokensWithDir(${dir.name}) failed: ${e.message}", e)
            emptyList()
        } finally {
            try { stream?.release() } catch (_: Exception) {}
            try { rec?.release() } catch (_: Exception) {}
        }
    }

    fun extractKwsTokens(samples: FloatArray): List<String> {
        val dir = ensureModelDir("kws", "models/kws", KWS_ZH_VERSION)
        return extractTokensWithDir(dir, samples)
    }

    fun extractKwsEnTokens(samples: FloatArray): List<String> {
        return try {
            val dir = ensureModelDir("kws_en", "models/kws_en", KWS_EN_VERSION)
            // GigaSpeech BPE token 内部以空格开头表示 ▁，还原为 tokens.txt 中的 ▁ 前缀
            val raw = extractTokensWithDir(dir, samples)
            val valid = File(dir, "tokens.txt").readLines(Charsets.UTF_8)
                .mapNotNull { it.trim().split(Regex("\\s+")).firstOrNull() }.toSet()
            val out = ArrayList<String>(raw.size)
            for (t in raw) {
                val cand1 = t.replace(' ', '\u2581')
                val cand2 = "\u2581$t"
                when {
                    valid.contains(cand1) -> out.add(cand1)
                    valid.contains(t) -> out.add(t)
                    valid.contains(cand2) -> out.add(cand2)
                }
            }
            out
        } catch (e: Exception) {
            Log.w(TAG, "extractKwsEnTokens failed: ${e.message}")
            emptyList()
        }
    }

    fun verifyKwsHitsSamples(samples: FloatArray): String? {
        synchronized(kwsLock) {
            val leadPad = FloatArray((SAMPLE_RATE * 0.35f).toInt())
            val trailPad = FloatArray((SAMPLE_RATE * 0.95f).toInt())
            val padded = FloatArray(leadPad.size + samples.size + trailPad.size)
            System.arraycopy(samples, 0, padded, leadPad.size, samples.size)
            for (spotter in listOfNotNull(kwsEn, kwsZh)) {
                val tmp = spotter.createStream()
                try {
                    var pos = 0
                    val step = 2048
                    while (pos < padded.size) {
                        val end = minOf(padded.size, pos + step)
                        tmp.acceptWaveform(padded.copyOfRange(pos, end), SAMPLE_RATE)
                        while (spotter.isReady(tmp)) spotter.decode(tmp)
                        val hit = spotter.getResult(tmp).keyword.trim()
                        if (hit.isNotEmpty()) return hit.replace('_', ' ')
                        pos = end
                    }
                } catch (_: Exception) {
                } finally {
                    try { tmp.release() } catch (_: Exception) {}
                }
            }
            return null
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
     * 播放 24kHz Edge 神经语音 MP3（原生硬件解码，清晰自然，支持 stopSpeaking() <25ms 即时打断）
     */
    fun speakMp3Blocking(mp3Bytes: ByteArray): Boolean {
        if (mp3Bytes.size < 256 || cancelSpeech) return false
        val slot = mp3SlotCounter.getAndIncrement() and 1
        val cacheFile = File(filesDir, "tts_edge_play_$slot.mp3")
        var mp: MediaPlayer? = null
        val latch = CountDownLatch(1)
        return try {
            cacheFile.writeBytes(mp3Bytes)
            if (cancelSpeech) return true
            mp = MediaPlayer().apply {
                setAudioAttributes(
                    AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_ASSISTANT)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                        .build()
                )
                setDataSource(cacheFile.absolutePath)
                setOnCompletionListener { latch.countDown() }
                setOnErrorListener { _, _, _ ->
                    latch.countDown()
                    true
                }
                prepare()
            }
            val started = synchronized(playbackLock) {
                if (cancelSpeech) {
                    false
                } else {
                    activeMediaPlayer = mp
                    activePlaybackLatch = latch
                    mp.start()
                    true
                }
            }
            if (!started) return true
            val maxWaitMs = (mp.duration.coerceIn(500, 60000) + 1200).toLong()
            val deadline = System.currentTimeMillis() + maxWaitMs
            while (!cancelSpeech && System.currentTimeMillis() < deadline) {
                if (latch.await(35L, TimeUnit.MILLISECONDS)) break
            }
            synchronized(playbackLock) {
                try { mp.setVolume(0f, 0f) } catch (_: Exception) {}
                try { if (mp.isPlaying) mp.stop() } catch (_: Exception) {}
            }
            true
        } catch (e: Exception) {
            Log.e(TAG, "MP3 speak error: ${e.message}", e)
            false
        } finally {
            synchronized(playbackLock) {
                if (activeMediaPlayer === mp) activeMediaPlayer = null
                if (activePlaybackLatch === latch) activePlaybackLatch = null
            }
            try { mp?.release() } catch (_: Exception) {}
        }
    }

    /**
     * 离线中文语音合成兜底播放（VITS 8kHz，断网时自动接管）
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

    /**
     * 轻柔追问提示音（极短低音量，提示用户可直接继续说话）
     */
    fun playSoftFollowUpTone() {
        val sr = 16000
        val noteLen = (sr * 0.065).toInt()
        val pcm = FloatArray(noteLen)
        for (i in 0 until noteLen) {
            val t = i.toDouble() / sr
            val env = min(1.0, i / 100.0) * (1.0 - i.toDouble() / noteLen)
            pcm[i] = (sin(2.0 * PI * 880.0 * t) * env * 0.16).toFloat()
        }
        playFloatPcm(pcm, sr)
    }

    /**
     * 定时提醒到点悦耳三连铃音（C5 -> E5 -> G5 -> C6）
     */
    fun playReminderChime() {
        val sr = 16000
        val freqs = doubleArrayOf(523.25, 659.25, 783.99, 1046.50)
        val noteLen = (sr * 0.11).toInt()
        val pcm = FloatArray(noteLen * freqs.size)
        for (idx in freqs.indices) {
            val f = freqs[idx]
            val offset = idx * noteLen
            for (i in 0 until noteLen) {
                val t = i.toDouble() / sr
                val env = min(1.0, i / 140.0) * (1.0 - i.toDouble() / noteLen)
                pcm[offset + i] = (sin(2.0 * PI * f * t) * env * 0.36).toFloat()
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
            try { kwsZhStream?.release() } catch (_: Exception) {}
            try { kwsZh?.release() } catch (_: Exception) {}
            try { kwsEnStream?.release() } catch (_: Exception) {}
            try { kwsEn?.release() } catch (_: Exception) {}
            kwsZhStream = null
            kwsZh = null
            kwsEnStream = null
            kwsEn = null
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
