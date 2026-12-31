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
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.math.PI
import kotlin.math.min
import kotlin.math.sin

/**
 * 全离线双引擎语音内核 + Edge 神经语音硬件 MP3 播放器（按需懒加载 + 空闲释放版）：
 *   1A) KWS 中文/混合引擎（zh-en-3M，低功耗单线程，maxActivePaths=8，常驻）
 *   1B) KWS 纯英文专用 BPE 引擎（gigaspeech-3.3M，仅配置英文唤醒词时按需常驻）
 *   2) Silero VAD 静音断句（0.2 MB，常驻）
 *   3) 3D-Speaker CAM++ 离线声纹（192 维向量）
 *   4) Paraformer int8 离线中文识别（78 MB，Tier 2：唤醒命中后台并行预热，回归 idle 后 120s 自动释放）
 *   5) VITS 离线中文兜底播报（31 MB，Tier 1：完全懒加载，仅断网兜底/离线模式时加载，播完 60s 自动释放）
 */
class VoiceEngine(private val assets: AssetManager, private val filesDir: File) {
    companion object {
        private const val TAG = "DeskVoiceEngine"
        const val SAMPLE_RATE = 16000
        private const val KWS_ZH_VERSION = "zh-en-3M-2025-12-20"
        private const val KWS_EN_VERSION = "gigaspeech-3.3M-2024-01-01"
        private const val ASR_MODEL_VERSION = "paraformer-zh-int8-2024-03-09"
        const val VITS_IDLE_UNLOAD_MS = 60_000L
        const val ASR_IDLE_UNLOAD_MS = 120_000L
    }

    private val kwsLock = Any()
    private val asrLock = Any()
    private val asrExtractLock = Any()
    private val ttsLock = Any()
    private val execLock = Any()

    private var kwsZh: KeywordSpotter? = null
    private var kwsZhStream: OnlineStream? = null
    private var kwsEn: KeywordSpotter? = null
    private var kwsEnStream: OnlineStream? = null
    private var vad: Vad? = null
    private var speakerExtractor: SpeakerEmbeddingExtractor? = null
    private var asr: OfflineRecognizer? = null
    private var tts: OfflineTts? = null

    private var prewarmExecutor: ExecutorService? = null
    private var lifecycleExecutor: ScheduledExecutorService? = null
    private var asrPrewarmFuture: Future<Boolean>? = null
    private var asrUnloadTask: ScheduledFuture<*>? = null
    private var ttsUnloadTask: ScheduledFuture<*>? = null
    private var asrLastActiveAt: Long = 0L
    private var ttsLastActiveAt: Long = 0L

    private val released = AtomicBoolean(false)
    private val asrBusy = AtomicBoolean(false)
    private val ttsBusy = AtomicBoolean(false)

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

    private fun getOrCreatePrewarmExecutor(): ExecutorService? = synchronized(execLock) {
        if (released.get()) return null
        val cur = prewarmExecutor
        if (cur != null && !cur.isShutdown) return cur
        Executors.newSingleThreadExecutor { r ->
            Thread(r, "DeskVoice-ModelPrewarm").apply { isDaemon = true }
        }.also { prewarmExecutor = it }
    }

    private fun getOrCreateLifecycleExecutor(): ScheduledExecutorService? = synchronized(execLock) {
        if (released.get()) return null
        val cur = lifecycleExecutor
        if (cur != null && !cur.isShutdown) return cur
        Executors.newSingleThreadScheduledExecutor { r ->
            Thread(r, "DeskVoice-ModelIdleReaper").apply { isDaemon = true }
        }.also { lifecycleExecutor = it }
    }

    /**
     * 将 78 MB Paraformer int8 一次性原子解压到 filesDir/asr，供 ONNX Runtime 原生文件直读，
     * 避免老平板每次冷加载走 APK AssetManager 缓冲拷贝带来的 4.9s 卡顿；磁盘不足或异常时自动回退 assets。
     */
    private fun ensureAsrModelDir(): File? = synchronized(asrExtractLock) {
        try {
            val dir = File(filesDir, "asr")
            if (!dir.exists() && !dir.mkdirs()) return null
            val verFile = File(dir, ".model_ver")
            val modelFile = File(dir, "model.int8.onnx")
            val tokensFile = File(dir, "tokens.txt")
            val curVer = if (verFile.exists()) {
                runCatching { verFile.readText(Charsets.UTF_8).trim() }.getOrDefault("")
            } else ""
            if (curVer == ASR_MODEL_VERSION
                && modelFile.exists() && modelFile.length() > 10_000_000L
                && tokensFile.exists() && tokensFile.length() > 1000L
            ) {
                return dir
            }
            if (filesDir.usableSpace < 160L * 1024L * 1024L) {
                Log.w(TAG, "Low disk space (${filesDir.usableSpace / (1024 * 1024)}MB), skip ASR disk pre-extract")
                return null
            }
            val t0 = System.currentTimeMillis()
            for (name in listOf("model.int8.onnx", "tokens.txt")) {
                val dst = File(dir, name)
                val tmp = File(dir, "$name.tmp")
                try {
                    assets.open("models/asr/$name").use { inp ->
                        FileOutputStream(tmp).use { out ->
                            val buf = ByteArray(128 * 1024)
                            while (true) {
                                val n = inp.read(buf)
                                if (n <= 0) break
                                out.write(buf, 0, n)
                            }
                            out.flush()
                        }
                    }
                    if (dst.exists()) dst.delete()
                    if (!tmp.renameTo(dst)) {
                        tmp.copyTo(dst, overwrite = true)
                        tmp.delete()
                    }
                } catch (e: Exception) {
                    try { tmp.delete() } catch (_: Exception) {}
                    throw e
                }
            }
            verFile.writeText(ASR_MODEL_VERSION, Charsets.UTF_8)
            Log.i(TAG, "Pre-extracted Paraformer ASR to filesDir (${modelFile.length() / (1024 * 1024)}MB) in ${System.currentTimeMillis() - t0}ms")
            dir
        } catch (e: Exception) {
            Log.w(TAG, "ensureAsrModelDir failed, fallback to AssetManager: ${e.message}")
            null
        }
    }

    private fun ensureAsrLoadedLocked(): OfflineRecognizer? {
        if (released.get()) return null
        asr?.let { return it }
        val t0 = System.currentTimeMillis()
        val diskDir = ensureAsrModelDir()
        val useDisk = diskDir != null
        val asrCfg = OfflineRecognizerConfig(
            featConfig = FeatureConfig(sampleRate = SAMPLE_RATE, featureDim = 80),
            modelConfig = OfflineModelConfig(
                paraformer = OfflineParaformerModelConfig(
                    model = if (useDisk) File(diskDir!!, "model.int8.onnx").absolutePath else "models/asr/model.int8.onnx"
                ),
                tokens = if (useDisk) File(diskDir!!, "tokens.txt").absolutePath else "models/asr/tokens.txt",
                numThreads = 2,
                debug = false,
                provider = "cpu"
            ),
            decodingMethod = "greedy_search"
        )
        return try {
            val loaded = OfflineRecognizer(assetManager = if (useDisk) null else assets, config = asrCfg)
            asr = loaded
            asrLastActiveAt = System.currentTimeMillis()
            Log.i(TAG, "Loaded offline Paraformer ASR on demand (${if (useDisk) "filesDir" else "assets"}) in ${asrLastActiveAt - t0}ms")
            loaded
        } catch (e: Exception) {
            Log.e(TAG, "Failed to load offline Paraformer ASR (${if (useDisk) "filesDir" else "assets"}): ${e.message}", e)
            if (useDisk) {
                try { File(diskDir!!, ".model_ver").delete() } catch (_: Exception) {}
                try {
                    val fbCfg = OfflineRecognizerConfig(
                        featConfig = FeatureConfig(sampleRate = SAMPLE_RATE, featureDim = 80),
                        modelConfig = OfflineModelConfig(
                            paraformer = OfflineParaformerModelConfig(model = "models/asr/model.int8.onnx"),
                            tokens = "models/asr/tokens.txt",
                            numThreads = 2,
                            debug = false,
                            provider = "cpu"
                        ),
                        decodingMethod = "greedy_search"
                    )
                    val fb = OfflineRecognizer(assetManager = assets, config = fbCfg)
                    asr = fb
                    asrLastActiveAt = System.currentTimeMillis()
                    Log.i(TAG, "Loaded offline Paraformer ASR on demand (assets-fallback) in ${asrLastActiveAt - t0}ms")
                    return fb
                } catch (e2: Exception) {
                    Log.e(TAG, "Fallback ASR load failed: ${e2.message}", e2)
                }
            }
            null
        }
    }

    private fun ensureTtsLoadedLocked(): OfflineTts? {
        if (released.get()) return null
        tts?.let { return it }
        val t0 = System.currentTimeMillis()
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
        return try {
            val loaded = OfflineTts(assetManager = assets, config = ttsCfg)
            tts = loaded
            ttsLastActiveAt = System.currentTimeMillis()
            Log.i(TAG, "Lazy-loaded offline VITS TTS in ${ttsLastActiveAt - t0}ms")
            loaded
        } catch (e: Exception) {
            Log.e(TAG, "Failed to lazy-load offline VITS TTS: ${e.message}", e)
            null
        }
    }

    /**
     * 取消待执行的 ASR 空闲释放任务
     */
    fun cancelAsrIdleUnload() {
        synchronized(asrLock) {
            try { asrUnloadTask?.cancel(false) } catch (_: Exception) {}
            asrUnloadTask = null
        }
    }

    /**
     * Tier 2：唤醒命中 / 手动触发瞬间在后台线程池异步预热 Paraformer int8，
     * 充分利用提示音与用户说话的 2–4 秒时间窗，不阻塞前台录音且避免常驻 ~190 MB 内存。
     */
    fun prewarmAsrAsync() {
        if (released.get()) return
        synchronized(asrLock) {
            try { asrUnloadTask?.cancel(false) } catch (_: Exception) {}
            asrUnloadTask = null
            asrLastActiveAt = System.currentTimeMillis()
            if (asr != null) return
            val existing = asrPrewarmFuture
            if (existing != null && !existing.isDone) return
            val exec = getOrCreatePrewarmExecutor() ?: return
            asrPrewarmFuture = exec.submit<Boolean> {
                synchronized(asrLock) {
                    if (released.get()) return@submit false
                    ensureAsrLoadedLocked() != null
                }
            }
        }
    }

    /**
     * 对话彻底回到 idle 后启动 120 秒空闲倒计时；超时且未在识别时在 asrLock 保护下安全释放 native Session
     */
    fun scheduleAsrIdleUnload(delayMs: Long = ASR_IDLE_UNLOAD_MS) {
        if (released.get()) return
        val exec = getOrCreateLifecycleExecutor() ?: return
        synchronized(asrLock) {
            try { asrUnloadTask?.cancel(false) } catch (_: Exception) {}
            asrUnloadTask = null
            val scheduledAt = System.currentTimeMillis()
            asrLastActiveAt = maxOf(asrLastActiveAt, scheduledAt)
            if (asr == null && (asrPrewarmFuture == null || asrPrewarmFuture?.isDone == true)) return
            asrUnloadTask = exec.schedule({
                synchronized(asrLock) {
                    if (released.get() || asrBusy.get()) return@schedule
                    val pending = asrPrewarmFuture
                    if (pending != null && !pending.isDone) return@schedule
                    val elapsed = System.currentTimeMillis() - asrLastActiveAt
                    if (elapsed < delayMs - 500L) return@schedule
                    val cur = asr ?: return@schedule
                    try { cur.release() } catch (e: Exception) {
                        Log.w(TAG, "Idle ASR release error: ${e.message}")
                    }
                    asr = null
                    asrPrewarmFuture = null
                    asrUnloadTask = null
                    Log.i(TAG, "Unloaded idle Paraformer ASR after ${elapsed / 1000}s")
                }
            }, delayMs, TimeUnit.MILLISECONDS)
        }
    }

    /**
     * Tier 1：离线 VITS 合成完毕后启动 60 秒空闲倒计时；超时且未在合成时在 ttsLock 保护下安全释放 native Session
     */
    private fun scheduleTtsIdleUnload(delayMs: Long = VITS_IDLE_UNLOAD_MS) {
        if (released.get()) return
        val exec = getOrCreateLifecycleExecutor() ?: return
        synchronized(ttsLock) {
            try { ttsUnloadTask?.cancel(false) } catch (_: Exception) {}
            ttsUnloadTask = null
            val scheduledAt = System.currentTimeMillis()
            ttsLastActiveAt = maxOf(ttsLastActiveAt, scheduledAt)
            if (tts == null) return
            ttsUnloadTask = exec.schedule({
                synchronized(ttsLock) {
                    if (released.get() || ttsBusy.get()) return@schedule
                    val elapsed = System.currentTimeMillis() - ttsLastActiveAt
                    if (elapsed < delayMs - 500L) return@schedule
                    val cur = tts ?: return@schedule
                    try { cur.release() } catch (e: Exception) {
                        Log.w(TAG, "Idle VITS release error: ${e.message}")
                    }
                    tts = null
                    ttsUnloadTask = null
                    Log.i(TAG, "Unloaded idle offline VITS TTS after ${elapsed / 1000}s")
                }
            }, delayMs, TimeUnit.MILLISECONDS)
        }
    }

    fun initAll(
        zhKeywordsContent: String,
        enKeywordsContent: String,
        keywordsThreshold: Float = 0.22f,
        onProgress: (String) -> Unit = {}
    ) {
        releaseModels()
        released.set(false)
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

        // Tier 1 & Tier 2 内存瘦身：Paraformer ASR (78MB) 与离线 VITS (31MB) 启动阶段不预常驻，按需加载并空闲自动释放
        isReady = true
        // 首次启动在低优后台线程一次性将 Paraformer 预解压到 filesDir（不加载进 ONNX 内存，纯磁盘就绪）
        Thread({
            try {
                if (!released.get()) ensureAsrModelDir()
            } catch (_: Exception) {}
        }, "DeskVoice-AsrDiskPrep").apply {
            priority = Thread.MIN_PRIORITY
            isDaemon = true
            start()
        }
        onProgress(if (speakerReady) "双语唤醒与声纹就绪（ASR/VITS 按需懒加载省内存）" else "离线唤醒引擎就绪（ASR/VITS 按需懒加载）")
        Log.i(TAG, "Standby models initialized (speakerReady=$speakerReady, enKws=${kwsEn != null}; ASR/VITS lazy-load enabled)")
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
        if (released.get() || samples.size < SAMPLE_RATE / 5) return ""
        val pendingFuture: Future<Boolean>? = synchronized(asrLock) {
            try { asrUnloadTask?.cancel(false) } catch (_: Exception) {}
            asrUnloadTask = null
            asrPrewarmFuture
        }
        // 在锁外等待后台预热任务完成，彻底避免与 prewarmExecutor 产生死锁
        if (pendingFuture != null && !pendingFuture.isDone) {
            try {
                pendingFuture.get(15L, TimeUnit.SECONDS)
            } catch (e: Exception) {
                Log.w(TAG, "Wait for ASR prewarm interrupted: ${e.message}")
            }
        }
        synchronized(asrLock) {
            if (released.get()) return ""
            asrBusy.set(true)
            try {
                val rec = ensureAsrLoadedLocked() ?: return ""
                val stream = rec.createStream()
                return try {
                    stream.acceptWaveform(samples, SAMPLE_RATE)
                    rec.decode(stream)
                    rec.getResult(stream).text.trim()
                } finally {
                    stream.release()
                }
            } finally {
                asrLastActiveAt = System.currentTimeMillis()
                asrBusy.set(false)
            }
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
     * 离线中文语音合成兜底播放（VITS 8kHz，Tier 1 按需懒加载 + 播完 60s 空闲自动释放）
     * 合成期在 ttsLock 互斥保护下完成，杜绝 native generate() 执行中途被空闲回收导致 JNI SIGSEGV。
     */
    fun speakBlocking(text: String, speakerId: Int = 10, speed: Float = 1.08f) {
        val clean = text.trim()
        if (released.get() || clean.isEmpty() || cancelSpeech) return
        var samples: FloatArray? = null
        var sampleRate = SAMPLE_RATE
        try {
            synchronized(ttsLock) {
                if (released.get() || cancelSpeech) return
                try { ttsUnloadTask?.cancel(false) } catch (_: Exception) {}
                ttsUnloadTask = null
                ttsBusy.set(true)
                try {
                    val engine = ensureTtsLoadedLocked() ?: return
                    if (cancelSpeech) return
                    val audio = engine.generate(text = clean, sid = speakerId, speed = speed)
                    if (!cancelSpeech && audio.samples.isNotEmpty()) {
                        samples = audio.samples
                        sampleRate = audio.sampleRate
                    }
                } finally {
                    ttsLastActiveAt = System.currentTimeMillis()
                    ttsBusy.set(false)
                }
            }
            val pcm = samples
            if (pcm != null && !cancelSpeech) {
                playFloatPcm(pcm, sampleRate)
            }
        } catch (e: Exception) {
            Log.e(TAG, "TTS speak error: ${e.message}", e)
        } finally {
            scheduleTtsIdleUnload(VITS_IDLE_UNLOAD_MS)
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

    private fun releaseModels() {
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
        vad = null
        speakerExtractor = null

        synchronized(asrLock) {
            try { asrUnloadTask?.cancel(false) } catch (_: Exception) {}
            try { asrPrewarmFuture?.cancel(false) } catch (_: Exception) {}
            asrUnloadTask = null
            asrPrewarmFuture = null
            try { asr?.release() } catch (_: Exception) {}
            asr = null
        }
        synchronized(ttsLock) {
            try { ttsUnloadTask?.cancel(false) } catch (_: Exception) {}
            ttsUnloadTask = null
            try { tts?.release() } catch (_: Exception) {}
            tts = null
        }
    }

    fun release() {
        released.set(true)
        synchronized(execLock) {
            try { lifecycleExecutor?.shutdownNow() } catch (_: Exception) {}
            try { prewarmExecutor?.shutdownNow() } catch (_: Exception) {}
            lifecycleExecutor = null
            prewarmExecutor = null
        }
        releaseModels()
    }
}
