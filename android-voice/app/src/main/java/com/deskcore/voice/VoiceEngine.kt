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
import com.k2fsa.sherpa.onnx.OnlineStream
import com.k2fsa.sherpa.onnx.OnlineTransducerModelConfig
import com.k2fsa.sherpa.onnx.SileroVadModelConfig
import com.k2fsa.sherpa.onnx.SpeakerEmbeddingExtractor
import com.k2fsa.sherpa.onnx.SpeakerEmbeddingExtractorConfig
import com.k2fsa.sherpa.onnx.Vad
import com.k2fsa.sherpa.onnx.VadModelConfig
import kotlin.math.PI
import kotlin.math.min
import kotlin.math.sin

/**
 * 全离线中文语音引擎：
 *   1) KWS 唤醒词（小七小七 / 你好小七，单线程低功耗）
 *   2) Silero VAD 静音断句
 *   3) 3D-Speaker CAM++ 离线中文声纹（192 维说话人向量提取）
 *   4) Paraformer int8 离线中文识别
 *   5) VITS 离线中文女声播报
 */
class VoiceEngine(private val assets: AssetManager) {
    companion object {
        private const val TAG = "DeskVoiceEngine"
        const val SAMPLE_RATE = 16000
    }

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

    fun initAll(keywordsThreshold: Float = 0.25f, onProgress: (String) -> Unit = {}) {
        release()
        onProgress("正在加载离线唤醒模型（小七小七 · 低功耗）...")
        val kwsCfg = KeywordSpotterConfig(
            featConfig = FeatureConfig(sampleRate = SAMPLE_RATE, featureDim = 80),
            modelConfig = OnlineModelConfig(
                transducer = OnlineTransducerModelConfig(
                    encoder = "models/kws/encoder.onnx",
                    decoder = "models/kws/decoder.onnx",
                    joiner = "models/kws/joiner.onnx"
                ),
                tokens = "models/kws/tokens.txt",
                numThreads = 1, // 单线程低功耗，配合能量门限大幅降低 24h 待机 CPU
                debug = false,
                provider = "cpu"
            ),
            maxActivePaths = 4,
            keywordsFile = "models/kws/keywords.txt",
            keywordsScore = 1.6f,
            keywordsThreshold = keywordsThreshold.coerceIn(0.10f, 0.70f),
            numTrailingBlanks = 1
        )
        kws = KeywordSpotter(assetManager = assets, config = kwsCfg)
        kwsStream = kws!!.createStream()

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

    fun resetKws() {
        val spotter = kws ?: return
        val stream = kwsStream ?: return
        spotter.reset(stream)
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
        // 至少 0.45 秒音频以保证声纹区分度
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
     * 离线中文语音合成并通过平板扬声器同步播放
     */
    fun speakBlocking(text: String, speakerId: Int = 10, speed: Float = 1.08f) {
        val engine = tts ?: return
        val clean = text.trim()
        if (clean.isEmpty()) return
        try {
            val audio = engine.generate(text = clean, sid = speakerId, speed = speed)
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
            track.write(shorts, 0, shorts.size)
            track.play()
            val durationMs = (samples.size * 1000L / sampleRate) + 120L
            Thread.sleep(durationMs)
            track.stop()
        } catch (e: Exception) {
            Log.e(TAG, "AudioTrack play error: ${e.message}")
        } finally {
            track.release()
        }
    }

    fun release() {
        isReady = false
        speakerReady = false
        try { kwsStream?.release() } catch (_: Exception) {}
        try { kws?.release() } catch (_: Exception) {}
        try { vad?.release() } catch (_: Exception) {}
        try { speakerExtractor?.release() } catch (_: Exception) {}
        try { asr?.release() } catch (_: Exception) {}
        try { tts?.release() } catch (_: Exception) {}
        kwsStream = null
        kws = null
        vad = null
        speakerExtractor = null
        asr = null
        tts = null
    }
}
