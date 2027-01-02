package com.deskcore.voice

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.media.audiofx.NoiseSuppressor
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.ByteArrayOutputStream
import java.io.InputStreamReader
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.URL
import java.text.SimpleDateFormat
import java.util.ArrayDeque
import java.util.Date
import java.util.Locale
import java.util.concurrent.Callable
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sqrt

/**
 * 24 小时后台离线双引擎唤醒 + 离线声纹纯净听写 + 微软 Edge 24kHz 自然神经语音（断网自动兜底离线 VITS）前台服务
 *   - 中文/混合唤醒词 -> zh-en-3M 引擎
 *   - 英文唤醒词（Gemini / Hey Gemini / Jarvis / Claude / DeepSeek 等）-> 专用纯英文 GigaSpeech BPE 引擎（0 重音/声调冲突）
 */
class VoiceWakeService : Service() {

    companion object {
        private const val TAG = "DeskVoiceService"
        private const val CHANNEL_ID = "desk_voice_wake"
        private const val NOTIF_ID = 7701

        const val ACTION_START = "com.deskcore.voice.START"
        const val ACTION_STOP = "com.deskcore.voice.STOP"
        const val ACTION_MANUAL_TRIGGER = "com.deskcore.voice.MANUAL_TRIGGER"
        const val ACTION_SPEAK_TEST = "com.deskcore.voice.SPEAK_TEST"
        const val ACTION_RUN_TEXT = "com.deskcore.voice.RUN_TEXT"
        const val ACTION_ENROLL_START = "com.deskcore.voice.ENROLL_START"
        const val ACTION_REINFORCE_START = "com.deskcore.voice.REINFORCE_START"
        const val ACTION_ENROLL_CANCEL = "com.deskcore.voice.ENROLL_CANCEL"
        const val ACTION_SYNC_POLICY = "com.deskcore.voice.SYNC_POLICY"
        const val ACTION_SYNC_TTS = "com.deskcore.voice.SYNC_TTS"
        const val ACTION_SYNC_VOICE_PREFS = "com.deskcore.voice.SYNC_VOICE_PREFS"
        const val ACTION_UPDATE_KEYWORDS = "com.deskcore.voice.UPDATE_KEYWORDS"
        const val ACTION_CALIBRATE_WAKE_WORD = "com.deskcore.voice.CALIBRATE_WAKE_WORD"
        const val ACTION_CLEAR_LEARNED_KW = "com.deskcore.voice.CLEAR_LEARNED_KW"
        const val ACTION_INTERRUPT = "com.deskcore.voice.INTERRUPT"
        const val ACTION_RECONNECT_CORE = "com.deskcore.voice.RECONNECT_CORE"

        const val EXTRA_TEXT = "text"
        const val EXTRA_SPEAKER_NAME = "speaker_name"
        const val EXTRA_SPEAKER_ROLE = "speaker_role"
        const val EXTRA_POLICY = "policy"
        const val EXTRA_KEYWORDS = "keywords"
        const val EXTRA_CALIBRATE_WORD = "calibrate_word"

        const val PREFS_NAME = "desk_voice_prefs"
        const val KEY_CORE_URL = "core_url"
        const val KEY_CORE_TOKEN = "core_token"
        const val KEY_THRESHOLD = "kws_threshold"
        const val KEY_SPEAKER_ID = "tts_speaker_id"
        const val KEY_TTS_PROVIDER = "tts_provider"
        const val KEY_TTS_VOICE = "tts_edge_voice"
        const val KEY_TTS_RATE = "tts_edge_rate"
        const val KEY_VP_THRESHOLD = "vp_threshold"
        const val KEY_VP_POLICY = "vp_policy"
        const val KEY_VP_PURE_LISTEN = "vp_pure_listen"
        const val KEY_VP_AUTO_LEARN = "vp_auto_learn"
        const val KEY_WAKE_WORDS = "wake_words_raw"
        const val KEY_WAKE_SCREEN = "wake_screen_on_kws"
        const val KEY_LEARNED_KW_RULES = "learned_kw_rules_json"
        const val KEY_FOLLOW_UP = "voice_follow_up_enabled"
        const val KEY_FOLLOW_UP_SEC = "voice_follow_up_sec"
        const val KEY_AUTO_DUCK = "voice_auto_duck_pc"

        const val DEFAULT_CORE_URL = "http://127.0.0.1:8890"
        const val DEFAULT_TTS_PROVIDER = "edge"
        const val DEFAULT_TTS_VOICE = "zh-CN-XiaoxiaoNeural"
        const val DEFAULT_TTS_RATE = "+5%"
        const val DEFAULT_VP_THRESHOLD = 0.55f
        const val DEFAULT_VP_POLICY = "tiered"
        const val DEFAULT_WAKE_WORDS = "小七小七, 你好小七"

        val TTS_VOICE_OPTIONS: List<Pair<String, String>> = listOf(
            "zh-CN-XiaoxiaoNeural" to "✨ 晓晓（温柔自然 · 推荐女声）",
            "zh-CN-XiaoyiNeural" to "🎀 晓伊（活泼甜美 · 少女音）",
            "zh-CN-YunxiNeural" to "🎧 云希（阳光少年 · B站热门男声）",
            "zh-CN-YunjianNeural" to "🎙️ 云健（磁性沉稳 · 解说男声）",
            "zh-CN-YunyangNeural" to "📻 云扬（清晰干练 · 专业播音）",
            "zh-CN-YunxiaNeural" to "🌟 云夏（软萌少年音）",
            "zh-CN-liaoning-XiaobeiNeural" to "😄 晓北（东北话 · 幽默女声）",
            "zh-CN-shaanxi-XiaoniNeural" to "🌿 晓妮（陕西话 · 爽朗女声）",
            "zh-TW-HsiaoChenNeural" to "🧋 晓臻（台湾甜美软糯女声）",
            "zh-TW-HsiaoYuNeural" to "🌸 晓雨（台湾温柔知性女声）",
            "zh-TW-YunJheNeural" to "☁️ 云哲（台湾温暖男声）",
            "zh-HK-HiuMaanNeural" to "🇭🇰 晓曼（粤语自然女声）",
            "zh-HK-WanLungNeural" to "🇭🇰 云龙（粤语清晰男声）",
            "en-US-EmmaMultilingualNeural" to "🌍 Emma（中英双语自然女声）",
            "en-US-AndrewMultilingualNeural" to "🌍 Andrew（中英双语自然男声）",
            "ja-JP-NanamiNeural" to "🇯🇵 Nanami（日语元气女声）",
            "offline" to "📴 仅使用平板本地离线 VITS"
        )

        val TTS_RATE_OPTIONS: List<Pair<String, String>> = listOf(
            "-10%" to "舒缓 (-10%)",
            "+0%" to "标准 (+0%)",
            "+5%" to "轻快 (+5%)",
            "+15%" to "干脆 (+15%)",
            "+25%" to "极速 (+25%)"
        )

        // 稍微放宽能量门限，确保 30~60cm 轻声念英文辅音起头（J/G/K/C/S）也能完整进入预缓冲
        private const val RMS_ENERGY_GATE = 0.0035f
        private const val GATE_HANGOVER_MS = 2200L

        @Volatile
        var running = false
            private set

        @Volatile
        var enrolling = false
            private set

        @Volatile
        var currentStateText = "未启动"
            private set

        @Volatile
        var activeWakeWordsDisplay = "小七小七 / 你好小七"
            private set

        @Volatile
        var enrollHintText = ""
            private set

        val logs = CopyOnWriteArrayList<String>()
        var onStatusChanged: (() -> Unit)? = null

        fun addLog(msg: String) {
            val ts = SimpleDateFormat("HH:mm:ss", Locale.getDefault()).format(Date())
            logs.add(0, "[$ts] $msg")
            while (logs.size > 50) logs.removeAt(logs.size - 1)
            onStatusChanged?.invoke()
        }

        fun updateState(txt: String) {
            currentStateText = txt
            onStatusChanged?.invoke()
        }

        fun loadLearnedRules(context: Context): MutableMap<String, MutableList<String>> {
            val sp = context.getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
            val raw = sp.getString(KEY_LEARNED_KW_RULES, "") ?: ""
            val map = LinkedHashMap<String, MutableList<String>>()
            if (raw.isBlank()) return map
            try {
                val obj = JSONObject(raw)
                val keys = obj.keys()
                while (keys.hasNext()) {
                    val k = keys.next()
                    val arr = obj.optJSONArray(k) ?: continue
                    val list = mutableListOf<String>()
                    for (i in 0 until arr.length()) {
                        val seq = arr.optString(i, "").trim()
                        if (seq.isNotEmpty()) list.add(seq)
                    }
                    if (list.isNotEmpty()) map[k] = list
                }
            } catch (_: Exception) {}
            return map
        }

        fun saveLearnedRule(context: Context, wakeWord: String, prefixedTokenSeq: String) {
            val key = wakeWord.trim()
            val seq = prefixedTokenSeq.trim()
            if (key.isEmpty() || seq.isEmpty()) return
            val map = loadLearnedRules(context)
            val existingKey = map.keys.firstOrNull { it.equals(key, ignoreCase = true) } ?: key
            val list = map.getOrPut(existingKey) { mutableListOf() }
            list.removeAll { it == seq }
            list.add(0, seq)
            while (list.size > 6) list.removeAt(list.size - 1)
            val obj = JSONObject()
            for ((k, v) in map) {
                val arr = JSONArray()
                for (item in v) arr.put(item)
                obj.put(k, arr)
            }
            context.getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
                .edit().putString(KEY_LEARNED_KW_RULES, obj.toString()).apply()
        }

        fun clearLearnedRules(context: Context) {
            context.getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
                .edit().remove(KEY_LEARNED_KW_RULES).apply()
        }
    }

    private data class EnrollRequest(val name: String, val role: String)
    private data class ReminderEvent(val text: String, val spoken: String)
    private data class SpeakEvent(
        val id: String,
        val text: String,
        val source: String,
        val wakeWord: String,
        val chime: Boolean,
        val wakeScreen: Boolean
    )
    private data class AskEvent(
        val askId: String,
        val prompt: String,
        val timeoutSec: Int,
        val source: String,
        val wakeWord: String,
        val wakeScreen: Boolean
    )
    private data class TurnOutcome(val spokeReply: Boolean, val followUpEligible: Boolean)
    private data class PurifyResult(
        val audio: FloatArray,
        val match: VoiceprintStore.MatchResult?,
        val origSec: Float,
        val keptSec: Float,
        val filtered: Boolean
    )

    private val loopActive = AtomicBoolean(false)
    private val manualTrigger = AtomicBoolean(false)
    private val enrollCancel = AtomicBoolean(false)
    private val interruptRequested = AtomicBoolean(false)
    private val pendingEnroll = AtomicReference<EnrollRequest?>(null)
    private val pendingReinforce = AtomicReference<String?>(null)
    private val pendingCalibrateWord = AtomicReference<String?>(null)
    private val pendingReminders = ConcurrentLinkedQueue<ReminderEvent>()
    private val pendingSpeaks = ConcurrentLinkedQueue<SpeakEvent>()
    private val pendingAsks = ConcurrentLinkedQueue<AskEvent>()
    private val activeExtAskId = AtomicReference<String?>(null)
    private val settledExtAskIds = CopyOnWriteArraySet<String>()
    private var workerThread: Thread? = null
    private var cancelSseThread: Thread? = null
    private val activeHttpConns = CopyOnWriteArraySet<HttpURLConnection>()
    private val ttsExecutor: ExecutorService = Executors.newFixedThreadPool(2)
    private val duckExecutor: ExecutorService = Executors.newSingleThreadExecutor()
    private val speakCommandExecutor: ExecutorService = Executors.newSingleThreadExecutor()
    @Volatile
    private var activeSseConn: HttpURLConnection? = null
    @Volatile
    private var sseConnected: Boolean = false
    @Volatile
    private var activeTurnCancelSeq: Int = -1
    private var engine: VoiceEngine? = null
    private var keywordConverter: PinyinKeywordConverter? = null
    private var wakeLock: PowerManager.WakeLock? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        createNotificationChannel()
        keywordConverter = PinyinKeywordConverter(assets)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                enrollCancel.set(true)
                stopLoop()
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
                return START_NOT_STICKY
            }
            ACTION_MANUAL_TRIGGER -> {
                if (running && !enrolling) {
                    manualTrigger.set(true)
                    addLog("👆 手动触发一次指令聆听")
                }
                return START_STICKY
            }
            ACTION_SPEAK_TEST -> {
                val txt = intent.getStringExtra(EXTRA_TEXT)
                    ?: "你好呀，我是小七，现在已经切换成微软自然神经音色，听起来是不是流畅很多啦？"
                speakCommandExecutor.execute {
                    val eng = engine
                    if (eng != null && eng.isReady) {
                        interruptRequested.set(false)
                        eng.resetSpeechCancel()
                        addLog("🔊 试听音色（${getTtsLabelShort()}）：$txt")
                        speakSmart(txt, eng)
                    } else {
                        addLog("⚠️ 语音引擎尚未就绪，请先启动监听")
                    }
                }
                return START_STICKY
            }
            ACTION_INTERRUPT -> {
                triggerInterrupt("手动按钮/通知栏", notifyCore = true)
                return START_STICKY
            }
            ACTION_RUN_TEXT -> {
                val txt = intent.getStringExtra(EXTRA_TEXT) ?: ""
                if (txt.isNotBlank()) {
                    Thread {
                        val eng = engine
                        handleTranscriptAndSpeak(txt, primaryWakeLabel(), null, eng)
                    }.start()
                }
                return START_STICKY
            }
            ACTION_ENROLL_START -> {
                val role = if (intent.getStringExtra(EXTRA_SPEAKER_ROLE) == "owner") "owner" else "member"
                val name = (intent.getStringExtra(EXTRA_SPEAKER_NAME) ?: "").trim()
                    .ifEmpty { if (role == "owner") "主人" else "成员" }
                if (!running) {
                    addLog("⚠️ 请先启动监听服务后再录入声纹")
                    return START_STICKY
                }
                enrollCancel.set(false)
                pendingEnroll.set(EnrollRequest(name, role))
                addLog("🛡️ 准备录入声纹：$name (${if (role == "owner") "主人" else "成员"})")
                return START_STICKY
            }
            ACTION_REINFORCE_START -> {
                val name = (intent.getStringExtra(EXTRA_SPEAKER_NAME) ?: "").trim()
                if (!running) {
                    addLog("⚠️ 请先启动监听服务后再强化训练声纹")
                    return START_STICKY
                }
                if (name.isEmpty()) return START_STICKY
                enrollCancel.set(false)
                pendingReinforce.set(name)
                addLog("💪 准备强化追加训练声纹：「$name」（保留旧声纹，追加多场景样本）")
                return START_STICKY
            }
            ACTION_ENROLL_CANCEL -> {
                enrollCancel.set(true)
                pendingEnroll.set(null)
                pendingReinforce.set(null)
                pendingCalibrateWord.set(null)
                addLog("⏹ 已请求取消当前录入/校准")
                return START_STICKY
            }
            ACTION_SYNC_POLICY -> {
                val p = intent.getStringExtra(EXTRA_POLICY) ?: getVoiceprintPolicy()
                if (p in listOf("tiered", "strict", "identify")) {
                    getSharedPreferences(PREFS_NAME, MODE_PRIVATE).edit().putString(KEY_VP_POLICY, p).apply()
                    Thread { pushPolicyToCore(p) }.start()
                }
                return START_STICKY
            }
            ACTION_SYNC_TTS -> {
                Thread { pushTtsToCore() }.start()
                return START_STICKY
            }
            ACTION_SYNC_VOICE_PREFS -> {
                Thread { pushVoicePrefsToCore() }.start()
                return START_STICKY
            }
            ACTION_UPDATE_KEYWORDS -> {
                val raw = (intent.getStringExtra(EXTRA_KEYWORDS) ?: getRawWakeWords()).trim()
                    .ifEmpty { DEFAULT_WAKE_WORDS }
                getSharedPreferences(PREFS_NAME, MODE_PRIVATE).edit().putString(KEY_WAKE_WORDS, raw).apply()
                Thread {
                    applyKeywordsHotReload(raw)
                }.start()
                return START_STICKY
            }
            ACTION_CALIBRATE_WAKE_WORD -> {
                val rawAll = (intent.getStringExtra(EXTRA_KEYWORDS) ?: getRawWakeWords()).trim()
                    .ifEmpty { DEFAULT_WAKE_WORDS }
                getSharedPreferences(PREFS_NAME, MODE_PRIVATE).edit().putString(KEY_WAKE_WORDS, rawAll).apply()
                val explicitWord = (intent.getStringExtra(EXTRA_CALIBRATE_WORD) ?: "").trim()
                val target = explicitWord.ifEmpty { pickTargetWordForCalibration(rawAll) }
                if (!running) {
                    addLog("⚠️ 请先启动监听服务后再校准唤醒词发音")
                    return START_STICKY
                }
                enrollCancel.set(false)
                pendingCalibrateWord.set(target)
                addLog("🎯 准备双引擎声学校准唤醒词：「$target」")
                return START_STICKY
            }
            ACTION_CLEAR_LEARNED_KW -> {
                clearLearnedRules(this)
                addLog("🧹 已清除自定义声学校准记录")
                Thread { applyKeywordsHotReload(getRawWakeWords()) }.start()
                return START_STICKY
            }
            ACTION_RECONNECT_CORE -> {
                if (running) {
                    Thread {
                        try { activeSseConn?.disconnect() } catch (_: Exception) {}
                        syncPolicyFromCore()
                        syncTtsFromCore()
                        syncVoicePrefsFromCore()
                    }.start()
                }
                return START_STICKY
            }
        }

        if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            updateState("缺少麦克风权限，请在 App 内授权")
            addLog("❌ 缺少 RECORD_AUDIO 权限，无法启动后台监听")
            stopSelf()
            return START_NOT_STICKY
        }

        startForegroundCompat("正在加载小七双语唤醒与声纹模型...")
        if (!running) {
            startLoop()
        }
        return START_STICKY
    }

    private fun pickTargetWordForCalibration(rawInput: String): String {
        val items = rawInput.split(Regex("[\r\n,，;；/]+"))
            .map { it.trim() }
            .filter { it.isNotEmpty() && !it.contains("@") }
        val enItem = items.lastOrNull { it.any { c -> c in 'a'..'z' || c in 'A'..'Z' } }
        return enItem ?: items.lastOrNull() ?: "小七小七"
    }

    private fun applyKeywordsHotReload(raw: String) {
        val conv = keywordConverter ?: PinyinKeywordConverter(assets).also { keywordConverter = it }
        try {
            val learned = loadLearnedRules(this)
            val res = conv.convertUserInput(raw, learned)
            if (res.zhKeywordsFileContent.isBlank() && res.enKeywordsFileContent.isBlank()) {
                addLog("❌ 未解析出有效唤醒词，请至少输入 2 个汉字或完整英文词")
                return
            }
            activeWakeWordsDisplay = res.activeDisplayWords.joinToString(" / ")
            for (w in res.warnings) addLog("⚠️ $w")
            val eng = engine
            if (eng != null && eng.isReady) {
                eng.reloadKeywords(res.zhKeywordsFileContent, res.enKeywordsFileContent, getKwsThreshold())
                val cnt = VoiceprintStore.loadAll(this).size
                updateState("🟢 低功耗监听中「${primaryWakeLabel()}」${if (cnt > 0) " · 声纹已启用($cnt)" else ""}")
                updateNotification("正在低功耗监听「$activeWakeWordsDisplay」")
                addLog("🎯 双引擎唤醒词已热生效：$activeWakeWordsDisplay（中文 ${res.zhRulesCount} 组 + 英文BPE ${res.enRulesCount} 组）")
                Log.i(TAG, "Active ZH KWS (${res.zhRulesCount}): ${res.zhKeywordsFileContent.lines().joinToString(" | ")}")
                Log.i(TAG, "Active EN BPE KWS (${res.enRulesCount}): ${res.enKeywordsFileContent.lines().joinToString(" | ")}")
            } else {
                addLog("💾 唤醒词已保存：$activeWakeWordsDisplay（启动监听时自动生效）")
            }
            onStatusChanged?.invoke()
        } catch (e: Exception) {
            addLog("❌ 唤醒词热更新失败：${e.message}")
        }
    }

    private fun primaryWakeLabel(): String {
        return activeWakeWordsDisplay.split(" / ").firstOrNull()?.trim().orEmpty().ifEmpty { "小七小七" }
    }

    private fun getRawWakeWords(): String {
        val sp = getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
        return (sp.getString(KEY_WAKE_WORDS, DEFAULT_WAKE_WORDS) ?: DEFAULT_WAKE_WORDS).trim()
            .ifEmpty { DEFAULT_WAKE_WORDS }
    }

    private fun getWakeScreenEnabled(): Boolean {
        return getSharedPreferences(PREFS_NAME, MODE_PRIVATE).getBoolean(KEY_WAKE_SCREEN, true)
    }

    private fun getPureListenEnabled(): Boolean {
        return getSharedPreferences(PREFS_NAME, MODE_PRIVATE).getBoolean(KEY_VP_PURE_LISTEN, true)
    }

    private fun getAutoLearnEnabled(): Boolean {
        return getSharedPreferences(PREFS_NAME, MODE_PRIVATE).getBoolean(KEY_VP_AUTO_LEARN, true)
    }

    private fun getFollowUpEnabled(): Boolean {
        return getSharedPreferences(PREFS_NAME, MODE_PRIVATE).getBoolean(KEY_FOLLOW_UP, true)
    }

    private fun getFollowUpSec(): Int {
        return getSharedPreferences(PREFS_NAME, MODE_PRIVATE).getInt(KEY_FOLLOW_UP_SEC, 5).coerceIn(3, 10)
    }

    private fun getAutoDuckEnabled(): Boolean {
        return getSharedPreferences(PREFS_NAME, MODE_PRIVATE).getBoolean(KEY_AUTO_DUCK, false)
    }

    private fun drainWarmupFrames(
        recorder: AudioRecord,
        chunkSamples: Int,
        frameCount: Int,
        checkEnrollCancel: Boolean = false
    ) {
        val discard = ShortArray(chunkSamples)
        for (i in 0 until frameCount) {
            if (!loopActive.get() || interruptRequested.get() || (checkEnrollCancel && enrollCancel.get())) break
            try {
                recorder.read(discard, 0, chunkSamples)
            } catch (_: Exception) {
                break
            }
        }
    }

    private fun ensureRecording(recorder: AudioRecord) {
        try {
            if (recorder.recordingState != AudioRecord.RECORDSTATE_RECORDING) {
                recorder.startRecording()
            }
        } catch (e: Exception) {
            Log.w(TAG, "ensureRecording warn: ${e.message}")
        }
    }

    private fun ensureStopped(recorder: AudioRecord) {
        try {
            if (recorder.recordingState == AudioRecord.RECORDSTATE_RECORDING) {
                recorder.stop()
            }
        } catch (e: Exception) {
            Log.w(TAG, "ensureStopped warn: ${e.message}")
        }
    }

    private fun getTtsProvider(): String {
        val v = getSharedPreferences(PREFS_NAME, MODE_PRIVATE).getString(KEY_TTS_PROVIDER, DEFAULT_TTS_PROVIDER)
        return if (v == "offline") "offline" else "edge"
    }

    private fun getTtsVoice(): String {
        return (getSharedPreferences(PREFS_NAME, MODE_PRIVATE).getString(KEY_TTS_VOICE, DEFAULT_TTS_VOICE)
            ?: DEFAULT_TTS_VOICE).trim().ifEmpty { DEFAULT_TTS_VOICE }
    }

    private fun getTtsRate(): String {
        return (getSharedPreferences(PREFS_NAME, MODE_PRIVATE).getString(KEY_TTS_RATE, DEFAULT_TTS_RATE)
            ?: DEFAULT_TTS_RATE).trim().ifEmpty { DEFAULT_TTS_RATE }
    }

    private fun getTtsLabelShort(): String {
        if (getTtsProvider() == "offline") return "离线 VITS"
        val v = getTtsVoice()
        return TTS_VOICE_OPTIONS.firstOrNull { it.first == v }?.second?.substringBefore("（")?.trim() ?: v
    }

    @Suppress("DEPRECATION")
    private fun wakeScreenBriefly() {
        if (!getWakeScreenEnabled()) return
        try {
            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
            if (!pm.isInteractive) {
                val wl = pm.newWakeLock(
                    PowerManager.SCREEN_BRIGHT_WAKE_LOCK or PowerManager.ACQUIRE_CAUSES_WAKEUP,
                    "DeskVoice::ScreenWake"
                )
                wl.acquire(9000L)
            }
        } catch (e: Exception) {
            Log.w(TAG, "wakeScreenBriefly failed: ${e.message}")
        }
    }

    private fun fetchCancelSeq(): Int {
        var conn: HttpURLConnection? = null
        return try {
            conn = (URL("${getCoreUrl()}/api/voice/cancel-seq").openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = 300
                readTimeout = 400
                applyCoreAuth(this)
            }
            if (conn.responseCode in 200..299) {
                val txt = BufferedReader(InputStreamReader(conn.inputStream, Charsets.UTF_8)).use { it.readText() }
                JSONObject(txt).optInt("seq", -1)
            } else -1
        } catch (_: Exception) {
            -1
        } finally {
            try { conn?.disconnect() } catch (_: Exception) {}
        }
    }

    private fun isCanceledAgainstTurn(baseCancelSeq: Int): Boolean {
        if (interruptRequested.get()) return true
        if (baseCancelSeq >= 0) {
            val cur = fetchCancelSeq()
            if (cur > baseCancelSeq) {
                triggerInterrupt("桌面浮窗退出按钮", notifyCore = false)
                return true
            }
        }
        return false
    }

    private fun triggerInterrupt(source: String, notifyCore: Boolean) {
        interruptRequested.set(true)
        if (enrolling) enrollCancel.set(true)
        engine?.stopSpeaking()
        for (c in activeHttpConns) {
            try { c.disconnect() } catch (_: Exception) {}
        }
        activeHttpConns.clear()
        Log.i(TAG, "Interrupt triggered (source=$source, notifyCore=$notifyCore)")
        addLog("⏹ 已打断当前语音交互（来源：$source）")
        val cnt = VoiceprintStore.loadAll(this).size
        if (running) {
            updateState("🟢 低功耗监听中「${primaryWakeLabel()}」${if (cnt > 0) " · 声纹已启用($cnt)" else ""}")
        }
        if (notifyCore) {
            Thread {
                try {
                    httpPostJson("${getCoreUrl()}/api/voice/cancel", JSONObject().apply { put("reason", source) }, 2000)
                } catch (_: Exception) {}
            }.start()
        }
    }

    private fun interruptActiveAskOnly(settledId: String, reason: String) {
        // 仅打断当前正在播报/等待录音的提问，不断开无关 HTTP 连接，不覆写队列下一题状态
        interruptRequested.set(true)
        engine?.stopSpeaking()
        Log.i(TAG, "Scoped ask-settled interrupt (askId=$settledId, reason=$reason)")
        addLog("🎛️ 当前提问 [$settledId] 已由外部结算 ($reason)")
    }

    private fun startCancelSseWatcher() {
        cancelSseThread = Thread({
            while (loopActive.get()) {
                var conn: HttpURLConnection? = null
                try {
                    conn = (URL("${getCoreUrl()}/api/voice/stream?role=voice").openConnection() as HttpURLConnection).apply {
                        requestMethod = "GET"
                        connectTimeout = 4000
                        // 服务端每 15s 发送心跳 ping，设置 35s 读超时确保中枢重启或僵死连接能自动重连
                        readTimeout = 35000
                        setRequestProperty("Accept", "text/event-stream")
                        setRequestProperty("Accept-Encoding", "identity")
                        setRequestProperty("Cache-Control", "no-cache")
                        applyCoreAuth(this)
                    }
                    activeSseConn = conn
                    if (conn.responseCode == 401) {
                        addLog("🔐 SSE 连接被拒 (401)：请在底部填写正确的 DESK_CORE_TOKEN")
                        try { Thread.sleep(6000L) } catch (_: Exception) {}
                    } else if (conn.responseCode in 200..299) {
                        sseConnected = true
                        Log.i(TAG, "Cancel/Reminder/MCP SSE connected to ${getCoreUrl()}")
                        BufferedReader(InputStreamReader(conn.inputStream, Charsets.UTF_8)).use { br ->
                            var currentEvent = ""
                            while (loopActive.get()) {
                                val line = br.readLine() ?: break
                                val trimmed = line.trim()
                                when {
                                    trimmed.isEmpty() -> currentEvent = ""
                                    trimmed.startsWith("event:") -> {
                                        currentEvent = trimmed.removePrefix("event:").trim()
                                        if (currentEvent == "cancel") {
                                            Log.i(TAG, "SSE received cancel event")
                                            triggerInterrupt("桌面浮窗退出按钮", notifyCore = false)
                                        }
                                    }
                                    trimmed.startsWith("data:") -> {
                                        val jsonStr = trimmed.removePrefix("data:").trim()
                                        if (currentEvent == "reminder") {
                                            try {
                                                val obj = JSONObject(jsonStr)
                                                val txt = obj.optString("text", "定时提醒")
                                                val spoken = obj.optString("spoken", "主人，提醒时间到啦：$txt。")
                                                pendingReminders.offer(ReminderEvent(txt, spoken))
                                                addLog("⏰ 收到中枢到点提醒：$txt")
                                            } catch (_: Exception) {}
                                        } else if (currentEvent == "speak") {
                                            try {
                                                val obj = JSONObject(jsonStr)
                                                val txt = obj.optString("text", "").trim()
                                                if (txt.isNotEmpty()) {
                                                    val id = obj.optString("id", "")
                                                    val src = obj.optString("source", "MCP")
                                                    val ww = obj.optString("wakeWord", "🔊 语音播报")
                                                    val chime = obj.optBoolean("chime", false)
                                                    val wakeScr = obj.optBoolean("wakeScreen", true)
                                                    pendingSpeaks.offer(SpeakEvent(id, txt, src, ww, chime, wakeScr))
                                                    addLog("🔊 收到外部播报 [$src]：${txt.take(40)}")
                                                }
                                            } catch (_: Exception) {}
                                        } else if (currentEvent == "ask") {
                                            try {
                                                val obj = JSONObject(jsonStr)
                                                val askId = obj.optString("askId", "").trim()
                                                val prompt = obj.optString("prompt", "").trim()
                                                if (askId.isNotEmpty() && prompt.isNotEmpty()) {
                                                    val timeoutSec = obj.optInt("timeoutSec", 20).coerceIn(5, 60)
                                                    val src = obj.optString("source", "MCP")
                                                    val ww = obj.optString("wakeWord", "🎙️ 语音提问")
                                                    val wakeScr = obj.optBoolean("wakeScreen", true)
                                                    pendingAsks.offer(AskEvent(askId, prompt, timeoutSec, src, ww, wakeScr))
                                                    addLog("❓ 收到外部语音提问 [$src]：${prompt.take(40)}")
                                                }
                                            } catch (_: Exception) {}
                                        } else if (currentEvent == "ask-settled") {
                                            try {
                                                val obj = JSONObject(jsonStr)
                                                val settledId = obj.optString("askId", "").trim()
                                                val reason = obj.optString("reason", "settled").trim()
                                                if (settledId.isNotEmpty()) {
                                                    if (settledExtAskIds.size > 64) settledExtAskIds.clear()
                                                    settledExtAskIds.add(settledId)
                                                    val it = pendingAsks.iterator()
                                                    while (it.hasNext()) {
                                                        if (it.next().askId == settledId) it.remove()
                                                    }
                                                    if (DeskVoiceProtocol.shouldInterruptActiveAsk(activeExtAskId.get(), settledId)) {
                                                        interruptActiveAskOnly(settledId, reason)
                                                    }
                                                }
                                            } catch (_: Exception) {}
                                        } else if (currentEvent == "ui-cmd") {
                                            try {
                                                val obj = JSONObject(jsonStr)
                                                val cmd = obj.optString("cmd", "")
                                                if (DeskVoiceProtocol.isWakeUiCommand(cmd)) {
                                                    wakeScreenBriefly()
                                                }
                                            } catch (_: Exception) {}
                                        }
                                    }
                                }
                            }
                        }
                    }
                } catch (e: Exception) {
                    Log.w(TAG, "SSE watcher reconnecting: ${e.message}")
                } finally {
                    sseConnected = false
                    try { conn?.disconnect() } catch (_: Exception) {}
                    if (activeSseConn === conn) activeSseConn = null
                }
                if (loopActive.get()) {
                    try { Thread.sleep(1500L) } catch (_: Exception) {}
                }
            }
        }, "DeskVoiceCancelSse").apply {
            isDaemon = true
            start()
        }
    }

    private fun buildServiceNotification(contentText: String): Notification {
        val openIntent = PendingIntent.getActivity(
            this, 0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val stopPending = PendingIntent.getService(
            this, 1,
            Intent(this, VoiceWakeService::class.java).apply { action = ACTION_INTERRUPT },
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("小七语音 · 24h 双语唤醒与自然语音")
            .setContentText(contentText)
            .setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setOngoing(true)
            .setSilent(true)
            .setContentIntent(openIntent)
            .addAction(android.R.drawable.ic_media_pause, "⏹ 打断播报", stopPending)
            .build()
    }

    private fun startForegroundCompat(contentText: String) {
        val notif = buildServiceNotification(contentText)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
        } else {
            startForeground(NOTIF_ID, notif)
        }
    }

    private fun updateNotification(contentText: String) {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        nm.notify(NOTIF_ID, buildServiceNotification(contentText))
    }

    private fun createNotificationChannel() {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val ch = NotificationChannel(CHANNEL_ID, "小七离线语音监听", NotificationManager.IMPORTANCE_LOW).apply {
            description = "24 小时低功耗离线监听中英双语唤醒词并校验声纹"
            setSound(null, null)
        }
        nm.createNotificationChannel(ch)
    }

    private fun getCoreUrl(): String {
        val sp = getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
        return (sp.getString(KEY_CORE_URL, DEFAULT_CORE_URL) ?: DEFAULT_CORE_URL).trimEnd('/')
    }

    private fun getCoreToken(): String {
        val sp = getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
        return (sp.getString(KEY_CORE_TOKEN, "") ?: "").trim()
    }

    private fun applyCoreAuth(conn: HttpURLConnection) {
        val tok = getCoreToken()
        if (tok.isNotEmpty()) {
            conn.setRequestProperty("X-DeskCore-Token", tok)
        }
    }

    private fun getKwsThreshold(): Float {
        return getSharedPreferences(PREFS_NAME, MODE_PRIVATE).getFloat(KEY_THRESHOLD, 0.22f)
    }

    private fun getVpThreshold(): Float {
        return getSharedPreferences(PREFS_NAME, MODE_PRIVATE).getFloat(KEY_VP_THRESHOLD, DEFAULT_VP_THRESHOLD)
    }

    private fun getVoiceprintPolicy(): String {
        val v = getSharedPreferences(PREFS_NAME, MODE_PRIVATE).getString(KEY_VP_POLICY, DEFAULT_VP_POLICY)
            ?: DEFAULT_VP_POLICY
        return if (v in listOf("tiered", "strict", "identify")) v else DEFAULT_VP_POLICY
    }

    private fun getSpeakerId(): Int {
        return getSharedPreferences(PREFS_NAME, MODE_PRIVATE).getInt(KEY_SPEAKER_ID, 10)
    }

    private fun calcRms(buf: FloatArray, len: Int = buf.size): Float {
        if (len <= 0) return 0f
        var sum = 0.0
        for (i in 0 until len) {
            val v = buf[i].toDouble()
            sum += v * v
        }
        return sqrt(sum / len).toFloat()
    }

    /**
     * 智能自然语音播报：优先走微软 Edge 24kHz 神经语音（直连 Desk Core /api/tts/synthesize，支持缓存秒播），
     * 若断网或超时则 0 感知无缝回退平板本地离线 VITS，绝不失声。
     */
    /**
     * 按句切分用于 Edge TTS 分句流水线：短句(<=28字)不拆分以最大化 LRU 缓存命中；
     * 长回复按句号/问号/感叹号切句并合并过短残句，保证首句快速出声且语调连贯。
     */
    private fun splitSentencesForTts(rawText: String): List<String> {
        val text = rawText.trim()
        if (text.length <= 28) return listOf(text)
        val pieces = ArrayList<String>()
        val sb = StringBuilder()
        val endChars = setOf('。', '！', '？', '!', '?', '\n', '；', ';')
        for (ch in text) {
            sb.append(ch)
            if (ch in endChars && sb.length >= 10) {
                val seg = sb.toString().trim()
                if (seg.isNotEmpty()) pieces.add(seg)
                sb.setLength(0)
            }
        }
        val tail = sb.toString().trim()
        if (tail.isNotEmpty()) pieces.add(tail)

        // 若单段仍过长 (>52字)，在逗号处适度再切，进一步降低首字延迟
        val refined = ArrayList<String>()
        for (p in pieces) {
            if (p.length <= 52) {
                refined.add(p)
            } else {
                var start = 0
                while (start < p.length) {
                    val maxEnd = min(p.length, start + 38)
                    if (maxEnd == p.length) {
                        refined.add(p.substring(start).trim())
                        break
                    }
                    var splitAt = -1
                    for (i in maxEnd downTo min(p.length - 1, start + 14)) {
                        if (p[i] == '，' || p[i] == ',' || p[i] == '、') {
                            splitAt = i + 1
                            break
                        }
                    }
                    if (splitAt <= start) splitAt = maxEnd
                    val sub = p.substring(start, splitAt).trim()
                    if (sub.isNotEmpty()) refined.add(sub)
                    start = splitAt
                }
            }
        }

        // 合并极短碎片 (<8字) 到相邻句，保持自然韵律
        val merged = ArrayList<String>()
        for (seg in refined) {
            if (merged.isNotEmpty() && seg.length < 8) {
                merged[merged.lastIndex] = merged.last() + seg
            } else if (merged.isNotEmpty() && merged.last().length < 8) {
                merged[merged.lastIndex] = merged.last() + seg
            } else {
                merged.add(seg)
            }
        }
        return if (merged.isEmpty()) listOf(text) else merged
    }

    /**
     * 智能自然语音播报（支持分句流水线预合成）：
     *   - 短句单次直连微软 Edge 24kHz（缓存命中 ~60ms 秒播）
     *   - 多句长回复：第 1 句与第 2 句并行发起，第 1 句到达立刻开播、后台流水预合成后续句，首字延迟降低 2~3 倍
     *   - 任意时刻支持 <25ms 秒级打断，断网或超时无缝回退本地离线 VITS
     */
    private fun speakSmart(text: String, eng: VoiceEngine?) {
        if (eng == null || text.isBlank() || interruptRequested.get()) return
        val provider = getTtsProvider()
        if (provider == "edge") {
            val voice = getTtsVoice()
            val rate = getTtsRate()
            val chunks = splitSentencesForTts(text)
            if (chunks.size <= 1) {
                val mp3 = fetchEdgeTtsMp3(chunks[0], voice, rate)
                if (interruptRequested.get()) return
                if (mp3 != null && mp3.size > 256) {
                    val ok = eng.speakMp3Blocking(mp3)
                    if (ok || interruptRequested.get()) return
                }
                if (!interruptRequested.get()) {
                    addLog("🫧 Edge 语音暂不可用，已自动回退平板离线音色")
                    eng.speakBlocking(text, getSpeakerId())
                }
                return
            }

            // 多句分句流水线（最多同时预取 2 句，首句到达立即开播）
            val tStart = System.currentTimeMillis()
            val futures = arrayOfNulls<Future<ByteArray?>>(chunks.size)
            fun submitFetch(idx: Int) {
                if (idx >= chunks.size || futures[idx] != null || interruptRequested.get()) return
                futures[idx] = ttsExecutor.submit(Callable {
                    if (interruptRequested.get()) null else fetchEdgeTtsMp3(chunks[idx], voice, rate)
                })
            }

            submitFetch(0)
            submitFetch(1)
            var fallbackNoted = false
            try {
                for (i in chunks.indices) {
                    if (interruptRequested.get()) break
                    // 当前句即将开播时，顺势预取后两句
                    submitFetch(i + 1)
                    submitFetch(i + 2)
                    val mp3 = try {
                        futures[i]?.get()
                    } catch (_: Exception) {
                        null
                    }
                    if (interruptRequested.get()) break
                    if (i == 0 && mp3 != null && mp3.size > 256) {
                        val firstMs = System.currentTimeMillis() - tStart
                        Log.i(TAG, "Pipelined TTS (${chunks.size} chunks): first chunk ready in ${firstMs}ms")
                        addLog("⚡ 分句流水线播报（${chunks.size} 句 · 首句 ${firstMs}ms 出声）")
                    }
                    if (mp3 != null && mp3.size > 256) {
                        val ok = eng.speakMp3Blocking(mp3)
                        if (!ok && !interruptRequested.get()) {
                            eng.speakBlocking(chunks[i], getSpeakerId())
                        }
                    } else if (!interruptRequested.get()) {
                        if (!fallbackNoted) {
                            fallbackNoted = true
                            addLog("🫧 Edge 语音暂不可用，已自动回退平板离线音色")
                        }
                        eng.speakBlocking(chunks[i], getSpeakerId())
                    }
                }
            } finally {
                for (f in futures) {
                    try { f?.cancel(true) } catch (_: Exception) {}
                }
            }
            return
        }
        if (!interruptRequested.get()) {
            eng.speakBlocking(text, getSpeakerId())
        }
    }

    private fun fetchEdgeTtsMp3(text: String, voice: String, rate: String): ByteArray? {
        var conn: HttpURLConnection? = null
        return try {
            conn = (URL("${getCoreUrl()}/api/tts/synthesize").openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                connectTimeout = 2500
                readTimeout = 8000
                doOutput = true
                setRequestProperty("Content-Type", "application/json; charset=utf-8")
                applyCoreAuth(this)
            }
            activeHttpConns.add(conn)
            val payload = JSONObject().apply {
                put("text", text)
                put("voice", voice)
                put("rate", rate)
            }
            OutputStreamWriter(conn.outputStream, Charsets.UTF_8).use { it.write(payload.toString()) }
            if (conn.responseCode in 200..299) {
                val hdrSeq = conn.getHeaderField("X-Voice-Cancel-Seq")?.toIntOrNull()
                val baseSeq = activeTurnCancelSeq
                if (hdrSeq != null && baseSeq >= 0 && hdrSeq > baseSeq) {
                    triggerInterrupt("桌面浮窗退出按钮(TTS头)", notifyCore = false)
                    return null
                }
                val baos = ByteArrayOutputStream(32768)
                conn.inputStream.use { inp ->
                    val buf = ByteArray(8192)
                    while (!interruptRequested.get()) {
                        val n = inp.read(buf)
                        if (n <= 0) break
                        baos.write(buf, 0, n)
                    }
                }
                if (interruptRequested.get()) null else baos.toByteArray()
            } else {
                null
            }
        } catch (e: Exception) {
            Log.w(TAG, "fetchEdgeTtsMp3 failed: ${e.message}")
            null
        } finally {
            if (conn != null) activeHttpConns.remove(conn)
            try { conn?.disconnect() } catch (_: Exception) {}
        }
    }

    private fun startLoop() {
        running = true
        loopActive.set(true)
        interruptRequested.set(false)
        enrollCancel.set(false)
        try {
            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "DeskVoice::WakeLock").apply {
                setReferenceCounted(false)
                acquire()
            }
        } catch (_: Exception) {}

        workerThread = Thread({
            val eng = VoiceEngine(assets, filesDir)
            engine = eng
            try {
                val conv = keywordConverter ?: PinyinKeywordConverter(assets).also { keywordConverter = it }
                val kwRes = conv.convertUserInput(getRawWakeWords(), loadLearnedRules(this))
                if (kwRes.activeDisplayWords.isNotEmpty()) {
                    activeWakeWordsDisplay = kwRes.activeDisplayWords.joinToString(" / ")
                }
                Log.i(TAG, "Init ZH KWS (${kwRes.zhRulesCount}): ${kwRes.zhKeywordsFileContent.lines().joinToString(" | ")}")
                Log.i(TAG, "Init EN BPE KWS (${kwRes.enRulesCount}): ${kwRes.enKeywordsFileContent.lines().joinToString(" | ")}")
                eng.initAll(kwRes.zhKeywordsFileContent, kwRes.enKeywordsFileContent, getKwsThreshold()) { step ->
                    updateState(step)
                    updateNotification(step)
                    addLog("⚙️ $step")
                }
            } catch (e: Exception) {
                Log.e(TAG, "Model init failed", e)
                updateState("模型加载失败：${e.message}")
                addLog("❌ 模型加载失败：${e.message}")
                running = false
                loopActive.set(false)
                return@Thread
            }

            syncPolicyFromCore()
            syncTtsFromCore()
            syncVoicePrefsFromCore()
            startCancelSseWatcher()

            val sr = VoiceEngine.SAMPLE_RATE
            val minBuf = AudioRecord.getMinBufferSize(
                sr,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT
            )
            val bufBytes = maxOf(minBuf * 2, sr * 2)
            val recorder = AudioRecord(
                MediaRecorder.AudioSource.VOICE_RECOGNITION,
                sr,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
                bufBytes
            )

            if (recorder.state != AudioRecord.STATE_INITIALIZED) {
                updateState("麦克风初始化失败")
                addLog("❌ AudioRecord 初始化失败")
                running = false
                loopActive.set(false)
                return@Thread
            }

            val chunkSamples = 512
            val shortBuf = ShortArray(chunkSamples)
            val floatBuf = FloatArray(chunkSamples)

            val maxRingFrames = 48
            val ringFrames = ArrayDeque<FloatArray>(maxRingFrames + 2)
            val kwsBatch = ArrayList<Float>(chunkSamples * 5)
            var kwsActive = false
            var lastVoiceEnergyMs = 0L

            recorder.startRecording()
            val profCount = VoiceprintStore.loadAll(this).size
            updateState("🟢 低功耗监听中「${primaryWakeLabel()}」${if (profCount > 0) " · 声纹已启用($profCount)" else ""}")
            updateNotification("正在低功耗监听「$activeWakeWordsDisplay」")
            addLog("🟢 已开启 24h 双语监听（唤醒词：$activeWakeWordsDisplay，音色：${getTtsLabelShort()}，已录声纹：$profCount）")

            try {
                while (loopActive.get()) {
                    val req = pendingEnroll.getAndSet(null)
                    if (req != null) {
                        runEnrollmentFlow(recorder, eng, req, chunkSamples)
                        ringFrames.clear()
                        kwsBatch.clear()
                        kwsActive = false
                        eng.resetKws()
                        ensureRecording(recorder)
                        val cnt = VoiceprintStore.loadAll(this).size
                        updateState("🟢 低功耗监听中「${primaryWakeLabel()}」${if (cnt > 0) " · 声纹已启用($cnt)" else ""}")
                        updateNotification("正在低功耗监听「$activeWakeWordsDisplay」")
                        continue
                    }

                    val reinforceTarget = pendingReinforce.getAndSet(null)
                    if (reinforceTarget != null) {
                        runReinforceFlow(recorder, eng, reinforceTarget, chunkSamples)
                        ringFrames.clear()
                        kwsBatch.clear()
                        kwsActive = false
                        eng.resetKws()
                        ensureRecording(recorder)
                        val cnt = VoiceprintStore.loadAll(this).size
                        updateState("🟢 低功耗监听中「${primaryWakeLabel()}」${if (cnt > 0) " · 声纹已启用($cnt)" else ""}")
                        updateNotification("正在低功耗监听「$activeWakeWordsDisplay」")
                        continue
                    }

                    val calWord = pendingCalibrateWord.getAndSet(null)
                    if (calWord != null) {
                        runWakeCalibrateFlow(recorder, eng, calWord, chunkSamples)
                        ringFrames.clear()
                        kwsBatch.clear()
                        kwsActive = false
                        eng.resetKws()
                        ensureRecording(recorder)
                        val cnt = VoiceprintStore.loadAll(this).size
                        updateState("🟢 低功耗监听中「${primaryWakeLabel()}」${if (cnt > 0) " · 声纹已启用($cnt)" else ""}")
                        updateNotification("正在低功耗监听「$activeWakeWordsDisplay」")
                        continue
                    }

                    val dueRem = pendingReminders.poll()
                    if (dueRem != null) {
                        ringFrames.clear()
                        kwsBatch.clear()
                        kwsActive = false
                        interruptRequested.set(false)
                        enrollCancel.set(false)
                        eng.resetSpeechCancel()
                        val remDuck = getAutoDuckEnabled()
                        if (remDuck) duckExecutor.execute { postVoiceDuck("begin") }
                        try {
                            wakeScreenBriefly()
                            ensureStopped(recorder)
                            eng.playReminderChime()
                            updateState("⏰ 定时提醒：${dueRem.text}")
                            updateNotification("⏰ 提醒到点：${dueRem.text}")
                            speakSmart(dueRem.spoken, eng)
                            postVoiceState("idle", "⏰ 定时提醒", "", "", null)
                        } finally {
                            if (remDuck) duckExecutor.execute { postVoiceDuck("end") }
                            eng.resetKws()
                            ensureRecording(recorder)
                            val cnt = VoiceprintStore.loadAll(this).size
                            updateState("🟢 低功耗监听中「${primaryWakeLabel()}」${if (cnt > 0) " · 声纹已启用($cnt)" else ""}")
                            updateNotification("正在低功耗监听「$activeWakeWordsDisplay」")
                        }
                        continue
                    }

                    val extSpeak = pendingSpeaks.poll()
                    if (extSpeak != null) {
                        ringFrames.clear()
                        kwsBatch.clear()
                        kwsActive = false
                        interruptRequested.set(false)
                        enrollCancel.set(false)
                        eng.resetSpeechCancel()
                        val speakDuck = getAutoDuckEnabled()
                        if (speakDuck) duckExecutor.execute { postVoiceDuck("begin") }
                        try {
                            if (extSpeak.wakeScreen) wakeScreenBriefly()
                            ensureStopped(recorder)
                            syncTtsFromCore()
                            if (extSpeak.chime) eng.playSoftFollowUpTone()
                            updateState("🔊 ${extSpeak.source}：${extSpeak.text.take(40)}")
                            updateNotification("🔊 ${extSpeak.source} 正在播报")
                            postVoiceState("speaking", extSpeak.wakeWord, extSpeak.source, extSpeak.text, null)
                            speakSmart(extSpeak.text, eng)
                            postVoiceState("idle", extSpeak.wakeWord, "", "", null)
                        } finally {
                            if (speakDuck) duckExecutor.execute { postVoiceDuck("end") }
                            eng.resetKws()
                            ensureRecording(recorder)
                            val cnt = VoiceprintStore.loadAll(this).size
                            updateState("🟢 低功耗监听中「${primaryWakeLabel()}」${if (cnt > 0) " · 声纹已启用($cnt)" else ""}")
                            updateNotification("正在低功耗监听「$activeWakeWordsDisplay」")
                        }
                        continue
                    }

                    val extAsk = pendingAsks.poll()
                    if (extAsk != null) {
                        // 先登记 activeExtAskId 再检查 settledExtAskIds，消灭出队与设值之间的窄窗口竞态
                        activeExtAskId.set(extAsk.askId)
                        if (settledExtAskIds.remove(extAsk.askId)) {
                            activeExtAskId.compareAndSet(extAsk.askId, null)
                            addLog("⏭️ 外部提问 [${extAsk.askId}] 已由外部结算，跳过播报")
                            continue
                        }
                        // 收到外部 Agent 语音提问时立刻后台预热 Paraformer（走 filesDir 磁盘直读）
                        eng.prewarmAsrAsync()
                        ringFrames.clear()
                        kwsBatch.clear()
                        kwsActive = false
                        interruptRequested.set(false)
                        enrollCancel.set(false)
                        eng.resetSpeechCancel()
                        val askDuck = getAutoDuckEnabled()
                        if (askDuck) duckExecutor.execute { postVoiceDuck("begin") }
                        var replied = false
                        var settledExternally = false
                        try {
                            if (extAsk.wakeScreen) wakeScreenBriefly()
                            ensureStopped(recorder)
                            syncTtsFromCore()
                            val askBaseSeq = fetchCancelSeq()
                            activeTurnCancelSeq = askBaseSeq
                            updateState("❓ ${extAsk.source}：${extAsk.prompt.take(36)}")
                            updateNotification("❓ ${extAsk.source} 等待你口头回复")
                            postVoiceState("speaking", extAsk.wakeWord, extAsk.source, extAsk.prompt, null)
                            speakSmart(extAsk.prompt, eng)
                            if (settledExtAskIds.contains(extAsk.askId)) {
                                addLog("🎛️ 外部提问 [${extAsk.askId}] 已在播报期间由物理旋钮结算")
                                settledExternally = true
                                replied = true
                            } else if (isCanceledAgainstTurn(askBaseSeq)) {
                                postAskReply(extAsk.askId, false, "", "canceled", null)
                                replied = true
                            } else {
                                try { Thread.sleep(160L) } catch (_: Exception) {}
                                eng.playSoftFollowUpTone()
                                try { Thread.sleep(110L) } catch (_: Exception) {}
                                eng.resetVad()
                                eng.resetKws()
                                postVoiceState("listening", extAsk.wakeWord, "请直接回答（${extAsk.timeoutSec}秒）…", extAsk.prompt, null)
                                updateState("🎙️ 等待口头回复（${extAsk.timeoutSec}s）...")
                                var nsEffect: NoiseSuppressor? = null
                                try {
                                    if (NoiseSuppressor.isAvailable()) {
                                        nsEffect = NoiseSuppressor.create(recorder.audioSessionId)?.apply { enabled = true }
                                    }
                                } catch (_: Exception) {}
                                ensureRecording(recorder)
                                drainWarmupFrames(recorder, chunkSamples, 4, checkEnrollCancel = false)
                                val enrolledList = VoiceprintStore.loadAll(this)
                                val vpThreshold = getVpThreshold()
                                val policy = syncPolicyFromCore()
                                val pureListen = getPureListenEnabled() && eng.speakerReady && enrolledList.isNotEmpty()
                                val ownerOnlyFilter = (policy == "strict") && enrolledList.any { it.role == "owner" }
                                val waitMs = extAsk.timeoutSec * 1000L
                                val recorded = try {
                                    if (pureListen) {
                                        recordCommandWithVoiceprintGuard(
                                            recorder = recorder,
                                            eng = eng,
                                            chunkSamples = chunkSamples,
                                            noSpeechTimeoutMs = waitMs,
                                            maxTotalMs = maxOf(10000L, minOf(waitMs, 20000L)),
                                            profiles = enrolledList,
                                            vpThreshold = vpThreshold,
                                            ownerOnly = ownerOnlyFilter
                                        )
                                    } else {
                                        recordCommandWithVad(recorder, eng, chunkSamples, waitMs, maxOf(10000L, minOf(waitMs, 20000L)), checkEnrollCancel = false)
                                    }
                                } finally {
                                    try { nsEffect?.enabled = false; nsEffect?.release() } catch (_: Exception) {}
                                }
                                ensureStopped(recorder)
                                if (settledExtAskIds.contains(extAsk.askId)) {
                                    addLog("🎛️ 外部提问 [${extAsk.askId}] 已在等待期间由物理旋钮结算")
                                    settledExternally = true
                                    replied = true
                                } else if (isCanceledAgainstTurn(askBaseSeq)) {
                                    postAskReply(extAsk.askId, false, "", "canceled", null)
                                    replied = true
                                } else if (recorded == null || recorded.size < sr / 4) {
                                    addLog("⏳ 外部语音提问超时未检测到回复")
                                    postAskReply(extAsk.askId, false, "", "timeout", null)
                                    replied = true
                                } else {
                                    eng.playChime(false)
                                    var matchResult: VoiceprintStore.MatchResult? = null
                                    if (eng.speakerReady && enrolledList.isNotEmpty()) {
                                        val emb = eng.extractSpeakerEmbedding(recorded)
                                        matchResult = VoiceprintStore.matchAgainst(enrolledList, emb, vpThreshold, ownerOnly = false)
                                    }
                                    updateState("🧠 正在识别口头回复...")
                                    val answer = eng.transcribeOffline(recorded)
                                    addLog("🗣️ 外部提问回复：${if (answer.isNotBlank()) answer else "(空)"}")
                                    if (!settledExtAskIds.contains(extAsk.askId)) {
                                        postAskReply(
                                            askId = extAsk.askId,
                                            answered = answer.isNotBlank(),
                                            text = answer,
                                            reason = if (answer.isNotBlank()) "ok" else "empty",
                                            speaker = matchResult
                                        )
                                    }
                                    replied = true
                                }
                            }
                            if (!settledExternally) {
                                postVoiceState("idle", extAsk.wakeWord, "", "", null)
                            }
                        } catch (e: Exception) {
                            addLog("❌ 外部语音提问处理异常：${e.message}")
                            if (!replied && !settledExtAskIds.contains(extAsk.askId)) {
                                postAskReply(extAsk.askId, false, "", "error", null)
                            }
                            if (!settledExternally) {
                                postVoiceState("idle", extAsk.wakeWord, "", "", null)
                            }
                        } finally {
                            activeExtAskId.compareAndSet(extAsk.askId, null)
                            settledExtAskIds.remove(extAsk.askId)
                            activeTurnCancelSeq = -1
                            if (askDuck) duckExecutor.execute { postVoiceDuck("end") }
                            eng.scheduleAsrIdleUnload()
                            eng.resetKws()
                            ensureRecording(recorder)
                            val cnt = VoiceprintStore.loadAll(this).size
                            updateState("🟢 低功耗监听中「${primaryWakeLabel()}」${if (cnt > 0) " · 声纹已启用($cnt)" else ""}")
                            updateNotification("正在低功耗监听「$activeWakeWordsDisplay」")
                        }
                        continue
                    }

                    val read = recorder.read(shortBuf, 0, chunkSamples)
                    if (read <= 0) continue
                    for (i in 0 until read) {
                        floatBuf[i] = shortBuf[i] / 32768.0f
                    }
                    val frameCopy = floatBuf.copyOf(read)
                    ringFrames.addLast(frameCopy)
                    while (ringFrames.size > maxRingFrames) ringFrames.removeFirst()

                    val now = System.currentTimeMillis()
                    val triggeredManually = manualTrigger.getAndSet(false)
                    var detectedKw: String? = if (triggeredManually) primaryWakeLabel() else null

                    if (detectedKw == null) {
                        val rms = calcRms(frameCopy, read)
                        if (rms >= RMS_ENERGY_GATE) {
                            lastVoiceEnergyMs = now
                            if (!kwsActive) {
                                kwsActive = true
                                eng.resetKws()
                                kwsBatch.clear()
                                val preRoll = ringFrames.toList().takeLast(18)
                                for (pf in preRoll) {
                                    for (s in pf) kwsBatch.add(s)
                                }
                            } else {
                                for (s in frameCopy) kwsBatch.add(s)
                            }
                        } else if (kwsActive) {
                            if (now - lastVoiceEnergyMs <= GATE_HANGOVER_MS) {
                                for (s in frameCopy) kwsBatch.add(s)
                            } else {
                                kwsActive = false
                                kwsBatch.clear()
                                eng.resetKws()
                            }
                        }

                        if (kwsActive && kwsBatch.size >= chunkSamples * 4) {
                            val feedArr = FloatArray(kwsBatch.size) { kwsBatch[it] }
                            kwsBatch.clear()
                            detectedKw = eng.feedKws(feedArr)
                        }
                    }

                    if (detectedKw != null) {
                        // Tier 2 内存瘦身：唤醒命中（含手动触发）瞬间异步预热 Paraformer int8，利用提示音+说话时间窗掩藏加载耗时
                        eng.prewarmAsrAsync()
                        val initWakeSnippet = if (!triggeredManually) flattenFrames(ringFrames.toList().takeLast(44)) else FloatArray(0)
                        ringFrames.clear()
                        kwsBatch.clear()
                        kwsActive = false
                        interruptRequested.set(false)
                        enrollCancel.set(false)
                        eng.resetSpeechCancel()

                        val policy = syncPolicyFromCore()
                        syncVoicePrefsFromCore()
                        val turnBaseCancelSeq = fetchCancelSeq()
                        activeTurnCancelSeq = turnBaseCancelSeq
                        val enrolledList = VoiceprintStore.loadAll(this)
                        val vpThreshold = getVpThreshold()
                        val pureListen = getPureListenEnabled() && eng.speakerReady && enrolledList.isNotEmpty()
                        val ownerOnlyFilter = (policy == "strict") && enrolledList.any { it.role == "owner" }
                        val autoDuckOn = getAutoDuckEnabled()

                        // 若用户主动开启了「唤醒暂避电脑媒体」，通过单线程队列严格串行执行 begin/end，避免竞态导致音乐无法恢复
                        if (autoDuckOn) {
                            duckExecutor.execute { postVoiceDuck("begin") }
                        }

                        try {
                            wakeScreenBriefly()
                            var turnIdx = 0
                            val maxFollowUpTurns = 4
                            var lastSpeakerMatch: VoiceprintStore.MatchResult? = null

                            while (loopActive.get() && !interruptRequested.get() && turnIdx <= maxFollowUpTurns) {
                                val isFollowUp = turnIdx > 0
                                val activeWakeLabel = if (isFollowUp) "💬 继续追问" else detectedKw
                                val wakeSnippet = if (isFollowUp) FloatArray(0) else initWakeSnippet
                                val followSec = getFollowUpSec()

                                if (!isFollowUp) {
                                    addLog("✨ 唤醒命中：「$detectedKw」${if (pureListen) "（声纹纯净听写中）" else ""}")
                                    updateState(if (pureListen) "🎙️ 正在聆听（仅收已录入声纹）..." else "🎙️ 正在聆听指令...")
                                    updateNotification("已唤醒，正在聆听你的指令...")
                                    postVoiceState("listening", activeWakeLabel, if (pureListen) "正在聆听（仅识别已录入声纹）…" else "正在聆听指令…", "", null)
                                    ensureStopped(recorder)
                                    eng.playChime(true)
                                    // 等待扬声器提示音余振散尽，防止回声误触发 VAD 导致“还没说话就结束”
                                    try { Thread.sleep(160L) } catch (_: Exception) {}
                                } else {
                                    // 播报结束后留 180ms 让扬声器余振散尽，并再次确认未被取消后再启追问窗口
                                    try { Thread.sleep(180L) } catch (_: Exception) {}
                                    if (isCanceledAgainstTurn(turnBaseCancelSeq)) {
                                        postVoiceState("idle", activeWakeLabel, "", "", null)
                                        break
                                    }
                                    addLog("💬 开启免唤醒追问窗口（${followSec}秒内可直接继续说）")
                                    updateState("💬 可直接追问（${followSec}s）...")
                                    postVoiceState("listening", activeWakeLabel, "可直接继续说话（${followSec}秒无声自动退回）…", "", lastSpeakerMatch)
                                    ensureStopped(recorder)
                                    eng.playSoftFollowUpTone()
                                    try { Thread.sleep(110L) } catch (_: Exception) {}
                                }

                                if (isCanceledAgainstTurn(turnBaseCancelSeq)) {
                                    postVoiceState("idle", activeWakeLabel, "", "", null)
                                    break
                                }

                                eng.resetVad()
                                eng.resetKws()

                                var nsEffect: NoiseSuppressor? = null
                                try {
                                    if (NoiseSuppressor.isAvailable()) {
                                        nsEffect = NoiseSuppressor.create(recorder.audioSessionId)?.apply { enabled = true }
                                    }
                                } catch (_: Exception) {}

                                ensureRecording(recorder)
                                // 丢弃刚开麦瞬间的硬件直流脉冲与残留提示音尾波（~192ms / ~128ms）
                                drainWarmupFrames(recorder, chunkSamples, if (isFollowUp) 4 else 6, checkEnrollCancel = false)

                                val noSpeechWaitMs = if (isFollowUp) followSec * 1000L else if (pureListen) 6800L else 6200L
                                val maxRecMs = if (isFollowUp) 8000L else 9500L
                                val recorded = try {
                                    if (pureListen) {
                                        recordCommandWithVoiceprintGuard(
                                            recorder = recorder,
                                            eng = eng,
                                            chunkSamples = chunkSamples,
                                            noSpeechTimeoutMs = noSpeechWaitMs,
                                            maxTotalMs = maxRecMs,
                                            profiles = enrolledList,
                                            vpThreshold = vpThreshold,
                                            ownerOnly = ownerOnlyFilter
                                        )
                                    } else {
                                        recordCommandWithVad(recorder, eng, chunkSamples, noSpeechWaitMs, maxRecMs, checkEnrollCancel = false)
                                    }
                                } finally {
                                    try { nsEffect?.enabled = false; nsEffect?.release() } catch (_: Exception) {}
                                }

                                if (interruptRequested.get()) {
                                    addLog("⏹ 聆听已手动中止")
                                    postVoiceState("idle", activeWakeLabel, "", "", null)
                                    break
                                }

                                if (recorded == null || recorded.size < sr / 4) {
                                    if (isFollowUp) {
                                        addLog("💤 追问窗口无新语音，已安静退回待机")
                                    } else {
                                        addLog(if (pureListen) "🫧 超时未检测到已录入声纹说话" else "⏳ 超时未检测到说话")
                                    }
                                    postVoiceState("idle", activeWakeLabel, "", "", null)
                                    break
                                }

                                ensureStopped(recorder)
                                eng.playChime(false)

                                var audioForAsr = recorded
                                var matchResult: VoiceprintStore.MatchResult? = null
                                var blockedByPureFilter = false
                                var heavilyFiltered = false

                                if (eng.speakerReady && enrolledList.isNotEmpty() && !interruptRequested.get()) {
                                    updateState(if (pureListen) "🛡️ 正在声纹提纯过滤背景声..." else "🛡️ 正在比对离线声纹...")
                                    val tSpk = System.currentTimeMillis()
                                    if (pureListen) {
                                        val pr = purifyAudioByVoiceprints(
                                            audio = recorded,
                                            wakeSnippet = wakeSnippet,
                                            eng = eng,
                                            profiles = enrolledList,
                                            vpThreshold = vpThreshold,
                                            ownerOnly = ownerOnlyFilter
                                        )
                                        val spkMs = System.currentTimeMillis() - tSpk
                                        matchResult = pr.match
                                        if (pr.audio.size < sr / 4 || matchResult == null || !matchResult.verified) {
                                            blockedByPureFilter = true
                                            val topPct = ((matchResult?.score ?: 0f) * 100).toInt()
                                            addLog("🔒 声纹纯净过滤(${spkMs}ms)：未检测到已录入声纹（最高 ${topPct}% < ${(vpThreshold * 100).toInt()}%），已忽略旁人/视频声音")
                                        } else {
                                            audioForAsr = pr.audio
                                            val keepRatio = if (pr.origSec > 0.1f) pr.keptSec / pr.origSec else 1f
                                            heavilyFiltered = pr.filtered && keepRatio < 0.72f
                                            val pct = (matchResult.score * 100).toInt()
                                            val badge = if (matchResult.isOwner) "👑 ${matchResult.name}" else "👤 ${matchResult.name}"
                                            if (pr.filtered) {
                                                addLog("🛡️ 声纹提纯(${spkMs}ms)：${"%.1f".format(pr.origSec)}s → ${"%.1f".format(pr.keptSec)}s · $badge ($pct%，已滤除旁人/外放声)")
                                            } else {
                                                addLog("🛡️ 声纹(${spkMs}ms)：$badge ($pct%, 策略=$policy)")
                                            }
                                        }
                                    } else {
                                        val combinedForVp = buildVoiceprintAudio(wakeSnippet, recorded)
                                        val emb = eng.extractSpeakerEmbedding(combinedForVp)
                                        matchResult = VoiceprintStore.matchAgainst(enrolledList, emb, vpThreshold, ownerOnly = false)
                                        val spkMs = System.currentTimeMillis() - tSpk
                                        val pct = (matchResult.score * 100).toInt()
                                        val badge = when {
                                            matchResult.isOwner -> "👑 ${matchResult.name}"
                                            matchResult.verified -> "👤 ${matchResult.name}"
                                            else -> "🫧 访客"
                                        }
                                        addLog("🛡️ 声纹(${spkMs}ms)：$badge ($pct%, 策略=$policy)")
                                    }
                                }

                                if (interruptRequested.get() || blockedByPureFilter) {
                                    postVoiceState("idle", activeWakeLabel, "", "", matchResult)
                                    break
                                }
                                if (policy == "strict" && matchResult != null && matchResult.enrolledCount > 0 && !matchResult.isOwner) {
                                    addLog("🔒 严格模式：非主人声音，已静默忽略")
                                    postVoiceState("idle", activeWakeLabel, "", "", matchResult)
                                    break
                                }

                                lastSpeakerMatch = matchResult
                                updateState("🧠 离线识别与思考中...")
                                val t0 = System.currentTimeMillis()
                                val transcript = eng.transcribeOffline(audioForAsr)
                                val asrMs = System.currentTimeMillis() - t0
                                addLog("📝 识别(${asrMs}ms)：$transcript")

                                if (transcript.isBlank() || interruptRequested.get()) {
                                    if (transcript.isBlank()) addLog("🫧 未识别到有效指令")
                                    postVoiceState("idle", activeWakeLabel, "", "", matchResult)
                                    break
                                }

                                // 高置信度防漂移在线自进化学习：净语音 >=1.2s、背景纯净、锚点匹配 >=70% 且涵盖新语态时悄悄吸收
                                if (getAutoLearnEnabled()
                                    && eng.speakerReady
                                    && !heavilyFiltered
                                    && transcript.length >= 2
                                    && audioForAsr.size >= (sr * 12) / 10
                                    && matchResult != null
                                    && matchResult.verified
                                ) {
                                    val pureEmb = eng.extractSpeakerEmbedding(audioForAsr)
                                    val lr = VoiceprintStore.tryAutoLearnSample(this, matchResult.name, pureEmb)
                                    if (lr.learned) {
                                        val aPct = (lr.anchorSim * 100).toInt()
                                        addLog("🧬 声纹自进化：已吸收「${matchResult.name}」新场景原型（锚点 ${aPct}% · 手动 ${lr.manualCount} + 自学 ${lr.learnedCount}）")
                                    }
                                }

                                val outcome = handleTranscriptAndSpeak(
                                    transcript = transcript,
                                    wakeWord = activeWakeLabel,
                                    speaker = matchResult,
                                    eng = eng,
                                    keepHudForFollowUp = getFollowUpEnabled() && (turnIdx < maxFollowUpTurns),
                                    baseCancelSeq = turnBaseCancelSeq
                                )
                                if (!outcome.spokeReply || !outcome.followUpEligible || !getFollowUpEnabled() || isCanceledAgainstTurn(turnBaseCancelSeq) || turnIdx >= maxFollowUpTurns) {
                                    postVoiceState("idle", activeWakeLabel, "", "", null)
                                    break
                                }
                                turnIdx++
                            }
                        } finally {
                            activeTurnCancelSeq = -1
                            if (autoDuckOn) {
                                duckExecutor.execute { postVoiceDuck("end") }
                            }
                            eng.scheduleAsrIdleUnload()
                            eng.resetKws()
                            ensureRecording(recorder)
                            val cnt = VoiceprintStore.loadAll(this).size
                            updateState("🟢 低功耗监听中「${primaryWakeLabel()}」${if (cnt > 0) " · 声纹已启用($cnt)" else ""}")
                            updateNotification("正在低功耗监听「$activeWakeWordsDisplay」")
                        }
                    }
                }
            } catch (e: Exception) {
                Log.e(TAG, "Audio loop error: ${e.message}", e)
                addLog("❌ 监听循环异常：${e.message}")
            } finally {
                try { recorder.stop() } catch (_: Exception) {}
                try { recorder.release() } catch (_: Exception) {}
                eng.release()
                engine = null
                running = false
                enrolling = false
                enrollHintText = ""
                updateState("已停止监听")
            }
        }, "DeskVoiceLoop")
        workerThread?.start()
    }

    /**
     * 双引擎唤醒词声学校准流程：同步提取中文引擎与纯英文 BPE 引擎的真实音素并热加载
     */
    private fun runWakeCalibrateFlow(
        recorder: AudioRecord,
        eng: VoiceEngine,
        targetWord: String,
        chunkSamples: Int
    ) {
        enrolling = true
        interruptRequested.set(false)
        eng.resetSpeechCancel()
        try {
            recorder.stop()
            val hasAscii = targetWord.any { it in 'a'..'z' || it in 'A'..'Z' }
            enrollHintText = "🎯 唤醒词发音校准：听到提示音后，请清晰自然地念一遍「$targetWord」"
            updateState("🎯 校准唤醒词发音：「$targetWord」")
            addLog("🎙️ [发音校准] 听到提示音后请自然念一遍：「$targetWord」")
            val speakPrompt = if (hasAscii) {
                "准备校准英文唤醒词发音，听到提示音后，请按你平时习惯清晰念一遍。"
            } else {
                "准备校准唤醒词，听到提示音后，请清晰念一遍${targetWord}。"
            }
            speakSmart(speakPrompt, eng)

            if (enrollCancel.get()) return
            eng.playChime(true)
            eng.resetVad()
            recorder.startRecording()
            val seg = recordCommandWithVad(recorder, eng, chunkSamples, 6500L, 3800L, checkEnrollCancel = true)
            recorder.stop()
            if (enrollCancel.get()) return

            if (seg == null || seg.size < VoiceEngine.SAMPLE_RATE / 4) {
                addLog("⚠️ 未检测到清晰人声，唤醒词校准已取消")
                speakSmart("没有听清你的声音，请安静一点再试一次。", eng)
                return
            }

            eng.playChime(false)
            updateState("🧠 正在提取「$targetWord」双引擎声学音素...")
            val learnedSummary = ArrayList<String>()
            if (hasAscii) {
                val enToks = eng.extractKwsEnTokens(seg)
                if (enToks.size >= 2) {
                    val seq = enToks.joinToString(" ")
                    saveLearnedRule(this, targetWord, "en:$seq")
                    learnedSummary.add("英文BPE[$seq]")
                }
            }
            val zhToks = eng.extractKwsTokens(seg)
            if (zhToks.size >= 2) {
                val seq = zhToks.joinToString(" ")
                saveLearnedRule(this, targetWord, "zh:$seq")
                learnedSummary.add("双语[$seq]")
            }

            if (learnedSummary.isEmpty()) {
                addLog("⚠️ 提取音素过短，请稍微清晰拉长再念一次")
                speakSmart("音素有点短，请稍微清晰一点再试一次。", eng)
                return
            }

            applyKeywordsHotReload(getRawWakeWords())
            val selfHit = eng.verifyKwsHitsSamples(seg)
            addLog("🎉 已双轨学会你的「$targetWord」：${learnedSummary.joinToString(" + ")}（自测：${if (selfHit != null) "秒命中「$selfHit」✅" else "已载入"}）")
            speakSmart("发音校准成功，现在直接喊就行啦。", eng)
        } catch (e: Exception) {
            addLog("❌ 唤醒词校准异常：${e.message}")
        } finally {
            enrolling = false
            enrollHintText = ""
            try { recorder.startRecording() } catch (_: Exception) {}
            onStatusChanged?.invoke()
        }
    }

    private fun recordCommandWithVoiceprintGuard(
        recorder: AudioRecord,
        eng: VoiceEngine,
        chunkSamples: Int,
        noSpeechTimeoutMs: Long,
        maxTotalMs: Long,
        profiles: List<VoiceprintStore.VoiceProfile>,
        vpThreshold: Float,
        ownerOnly: Boolean
    ): FloatArray? {
        val sr = VoiceEngine.SAMPLE_RATE
        val sBuf = ShortArray(chunkSamples)
        val fBuf = FloatArray(chunkSamples)
        val rawAll = ArrayList<Float>(sr * 4)
        val preRoll = ArrayDeque<FloatArray>(16)
        val startMs = System.currentTimeMillis()

        var speechStarted = false
        var speechStartMs = startMs
        var lastSpeechMs = startMs
        var consecutiveSpeechFrames = 0
        var totalSpeechFrames = 0

        var enrolledDetected = false
        var lastEnrolledMs = startMs
        var lastCheckSamples = 0
        val winSamples = sr
        val minCmdSamples = (sr * 45) / 100 // 0.45s 最小有效语音长度，避免回声/短噪提前结束
        val checkStepSamples = (sr * 0.45f).toInt()
        val realtimeThresh = (vpThreshold - 0.07f).coerceIn(0.40f, 0.72f)

        fun resetCaptureBuffer() {
            rawAll.clear()
            preRoll.clear()
            lastCheckSamples = 0
            speechStarted = false
            consecutiveSpeechFrames = 0
            totalSpeechFrames = 0
            eng.resetVad()
        }

        while (loopActive.get() && !interruptRequested.get()) {
            val now = System.currentTimeMillis()
            val elapsed = now - startMs
            if (!speechStarted && elapsed > noSpeechTimeoutMs) return null
            if (!enrolledDetected && elapsed > noSpeechTimeoutMs + 2200L) break
            if (speechStarted && (now - speechStartMs) > maxTotalMs) break

            val read = recorder.read(sBuf, 0, chunkSamples)
            if (read != chunkSamples) continue
            for (i in 0 until chunkSamples) {
                fBuf[i] = sBuf[i] / 32768.0f
            }

            val speaking = eng.acceptVadChunk(fBuf)
            if (speaking) {
                consecutiveSpeechFrames++
                totalSpeechFrames++
                lastSpeechMs = now
                // 连续至少 5 帧 (~160ms) 持续人声才正式进入说话态，彻底杜绝提示音尾波/瞬态噪声误触发早退
                if (!speechStarted && consecutiveSpeechFrames >= 5) {
                    speechStarted = true
                    speechStartMs = now
                    for (pf in preRoll) {
                        for (x in pf) rawAll.add(x)
                    }
                    preRoll.clear()
                }
            } else {
                consecutiveSpeechFrames = 0
            }

            if (speechStarted) {
                for (i in 0 until chunkSamples) rawAll.add(fBuf[i])
            } else {
                preRoll.addLast(fBuf.copyOf())
                while (preRoll.size > 12) preRoll.removeFirst()
            }

            if (speechStarted && rawAll.size >= winSamples && rawAll.size - lastCheckSamples >= checkStepSamples) {
                lastCheckSamples = rawAll.size
                val startIdx = rawAll.size - winSamples
                val tail = FloatArray(winSamples) { rawAll[startIdx + it] }
                if (calcRms(tail) >= 0.007f) {
                    val emb = eng.extractSpeakerEmbedding(tail)
                    val m = VoiceprintStore.matchAgainst(profiles, emb, realtimeThresh, ownerOnly = ownerOnly)
                    if (m.verified) {
                        enrolledDetected = true
                        lastEnrolledMs = now
                    } else if (enrolledDetected && (now - lastEnrolledMs) >= 1350L) {
                        break
                    }
                }
            }

            val seg = eng.popVadSegment()
            if (seg != null) {
                if (seg.size < minCmdSamples) {
                    // 极短脉冲/回声片段：若尚未听到主人声音，直接丢弃并继续安心等待用户开口
                    if (!enrolledDetected) {
                        resetCaptureBuffer()
                        continue
                    } else if (rawAll.size >= minCmdSamples) {
                        return FloatArray(rawAll.size) { rawAll[it] }
                    }
                } else {
                    val emb = eng.extractSpeakerEmbedding(seg)
                    val m = VoiceprintStore.matchAgainst(profiles, emb, realtimeThresh, ownerOnly = ownerOnly)
                    if (m.verified || enrolledDetected) {
                        return seg
                    } else {
                        // 背景音乐/B站视频/旁人声音：静默丢弃并重置 VAD，继续在窗口内等待主人说话
                        resetCaptureBuffer()
                        continue
                    }
                }
            }

            if (speechStarted && (now - lastSpeechMs) > 1250L) {
                if (enrolledDetected && rawAll.size >= minCmdSamples) {
                    break
                }
                if (rawAll.size >= minCmdSamples && totalSpeechFrames >= 8) {
                    val cand = FloatArray(rawAll.size) { rawAll[it] }
                    val emb = eng.extractSpeakerEmbedding(cand)
                    val m = VoiceprintStore.matchAgainst(profiles, emb, realtimeThresh, ownerOnly = ownerOnly)
                    if (m.verified) {
                        return cand
                    }
                }
                // 这段短暂声音并非已录入声纹（如背景音乐/提示音回声），丢弃后继续等待主人开口
                if (elapsed < noSpeechTimeoutMs) {
                    resetCaptureBuffer()
                    continue
                }
                break
            }
        }

        if (enrolledDetected && rawAll.size >= minCmdSamples) {
            return FloatArray(rawAll.size) { rawAll[it] }
        }
        if (rawAll.size >= minCmdSamples && totalSpeechFrames >= 8) {
            val cand = FloatArray(rawAll.size) { rawAll[it] }
            val emb = eng.extractSpeakerEmbedding(cand)
            val m = VoiceprintStore.matchAgainst(profiles, emb, realtimeThresh, ownerOnly = ownerOnly)
            if (m.verified) return cand
        }
        val flushed = eng.flushVad()
        if (flushed != null && flushed.size >= minCmdSamples) {
            val emb = eng.extractSpeakerEmbedding(flushed)
            val m = VoiceprintStore.matchAgainst(profiles, emb, realtimeThresh, ownerOnly = ownerOnly)
            if (m.verified || enrolledDetected) return flushed
        }
        return null
    }

    private fun purifyAudioByVoiceprints(
        audio: FloatArray,
        wakeSnippet: FloatArray,
        eng: VoiceEngine,
        profiles: List<VoiceprintStore.VoiceProfile>,
        vpThreshold: Float,
        ownerOnly: Boolean
    ): PurifyResult {
        val sr = VoiceEngine.SAMPLE_RATE
        val n = audio.size
        val origSec = n.toFloat() / sr

        if (n <= (sr * 135) / 100) {
            val probe = buildVoiceprintAudio(wakeSnippet, audio)
            val emb = eng.extractSpeakerEmbedding(probe)
            val m = VoiceprintStore.matchAgainst(profiles, emb, vpThreshold, ownerOnly = ownerOnly)
            return if (m.verified) {
                PurifyResult(audio, m, origSec, origSec, filtered = false)
            } else {
                PurifyResult(FloatArray(0), m, origSec, 0f, filtered = true)
            }
        }

        val win = sr
        val hop = (sr * 0.32f).toInt()
        data class WinScore(val pos: Int, val end: Int, val score: Float)
        val windows = ArrayList<WinScore>()
        var pos = 0
        while (pos < n) {
            var end = min(n, pos + win)
            var start = pos
            if (end - start < (sr * 55) / 100 && start > 0) {
                start = max(0, n - win)
                end = n
            }
            val seg = audio.copyOfRange(start, end)
            val sc = if (calcRms(seg) >= 0.006f) {
                val emb = eng.extractSpeakerEmbedding(seg)
                VoiceprintStore.matchAgainst(profiles, emb, vpThreshold, ownerOnly = ownerOnly).score
            } else {
                0f
            }
            windows.add(WinScore(start, end, sc))
            if (end >= n) break
            pos += hop
        }

        val peak = windows.maxOfOrNull { it.score } ?: 0f
        if (peak < vpThreshold) {
            val wholeEmb = eng.extractSpeakerEmbedding(audio)
            val wholeMatch = VoiceprintStore.matchAgainst(profiles, wholeEmb, vpThreshold, ownerOnly = ownerOnly)
            if (wholeMatch.verified) {
                return PurifyResult(audio, wholeMatch, origSec, origSec, filtered = false)
            }
            val bestScore = max(peak, wholeMatch.score)
            val rejected = wholeMatch.copy(score = bestScore, verified = false)
            return PurifyResult(FloatArray(0), rejected, origSec, 0f, filtered = true)
        }

        val effThresh = max(vpThreshold, min(0.68f, peak - 0.18f))
        val mask = BooleanArray(n)
        for (w in windows) {
            if (w.score >= effThresh) {
                val trim = ((w.end - w.pos) * 0.12f).toInt()
                val c0 = if (w.pos == 0) 0 else w.pos + trim
                val c1 = if (w.end == n) n else w.end - trim
                for (k in c0 until c1) mask[k] = true
            }
        }

        val kept = ArrayList<Float>(n)
        val minSpan = (sr * 0.28f).toInt()
        val gapSamples = (sr * 0.12f).toInt()
        var i = 0
        while (i < n) {
            if (mask[i]) {
                var j = i
                while (j < n && mask[j]) j++
                if (j - i >= minSpan) {
                    if (kept.isNotEmpty()) {
                        for (g in 0 until gapSamples) kept.add(0f)
                    }
                    for (k in i until j) kept.add(audio[k])
                }
                i = j
            } else {
                i++
            }
        }

        if (kept.size < sr / 4) {
            val wholeEmb = eng.extractSpeakerEmbedding(audio)
            val fallbackMatch = VoiceprintStore.matchAgainst(profiles, wholeEmb, vpThreshold, ownerOnly = ownerOnly)
            return PurifyResult(FloatArray(0), fallbackMatch.copy(verified = false), origSec, 0f, filtered = true)
        }

        val outArr = FloatArray(kept.size) { kept[it] }
        val keptSec = outArr.size.toFloat() / sr
        val finalEmb = eng.extractSpeakerEmbedding(if (outArr.size >= (sr * 5) / 10) outArr else buildVoiceprintAudio(wakeSnippet, outArr))
        val finalMatch = VoiceprintStore.matchAgainst(profiles, finalEmb, vpThreshold, ownerOnly = ownerOnly)
        val effectiveMatch = if (finalMatch.verified) finalMatch else finalMatch.copy(score = max(finalMatch.score, peak), verified = true)
        val actuallyFiltered = (origSec - keptSec) >= 0.45f
        return PurifyResult(outArr, effectiveMatch, origSec, keptSec, filtered = actuallyFiltered)
    }

    private fun buildVoiceprintAudio(wakeSnippet: FloatArray, cmdAudio: FloatArray): FloatArray {
        val sr = VoiceEngine.SAMPLE_RATE
        if (cmdAudio.size >= (sr * 18) / 10 || wakeSnippet.size < sr / 2) {
            return cmdAudio
        }
        val merged = FloatArray(wakeSnippet.size + cmdAudio.size)
        System.arraycopy(wakeSnippet, 0, merged, 0, wakeSnippet.size)
        System.arraycopy(cmdAudio, 0, merged, wakeSnippet.size, cmdAudio.size)
        return merged
    }

    private fun flattenFrames(frames: List<FloatArray>): FloatArray {
        var total = 0
        for (f in frames) total += f.size
        val out = FloatArray(total)
        var pos = 0
        for (f in frames) {
            System.arraycopy(f, 0, out, pos, f.size)
            pos += f.size
        }
        return out
    }

    /**
     * 多场景强化追加训练：不覆盖已有声纹，引导用户在「靠后自然 / 偏轻声 / 干脆快语速」3 种场景补录，
     * 每句均校验与原锚点一致性 (>=42%) 防止环境杂音污染档案。
     */
    private fun runReinforceFlow(recorder: AudioRecord, eng: VoiceEngine, targetName: String, chunkSamples: Int) {
        if (!eng.speakerReady) {
            addLog("❌ 声纹模型未加载，无法强化训练")
            return
        }
        val existing = VoiceprintStore.findByName(this, targetName)
        if (existing == null) {
            addLog("⚠️ 未找到声纹档案「$targetName」，请先录入初始声纹")
            return
        }
        enrolling = true
        interruptRequested.set(false)
        eng.resetSpeechCancel()
        val wk = primaryWakeLabel()
        val stages = listOf(
            Triple("稍微靠后坐姿、正常放松音量", "$wk，帮我看一下今天天气怎么样", "第一句，请稍微靠后一点，用平时放松的音量念。"),
            Triple("偏轻声、模拟夜间安静说话", "$wk，打开B站看看最近有什么新视频", "第二句，请偏轻声一点，像晚上安静时那样自然念。"),
            Triple("语速稍快、干脆利落的短指令", "$wk，声音调小一点然后切下一首", "最后一句，请语速稍快，干脆利落地念一遍。")
        )
        val collected = mutableListOf<FloatArray>()
        val scores = mutableListOf<Float>()
        try {
            ensureStopped(recorder)
            enrollHintText = "💪 正在强化训练「$targetName」（已有 ${existing.manualCount} 条手动原型 + ${existing.learnedCount} 条自学习原型）..."
            updateState("💪 声纹强化训练：$targetName (0/3)")
            speakSmart("开始为${targetName}进行多场景声纹强化训练，一共三句，原有声纹会完整保留。", eng)

            var step = 0
            var retries = 0
            while (step < stages.size && loopActive.get() && !enrollCancel.get()) {
                val (styleHint, phrase, voiceCue) = stages[step]
                enrollHintText = "💪 强化第 ${step + 1}/3 句【$styleHint】：请念「$phrase」"
                updateState("🎙️ 强化 $targetName (${step + 1}/3)：$styleHint")
                addLog("🎙️ [强化 ${step + 1}/3 · $styleHint] 请朗读：「$phrase」")
                speakSmart(voiceCue, eng)
                if (enrollCancel.get()) break

                eng.playChime(true)
                try { Thread.sleep(150L) } catch (_: Exception) {}
                eng.resetVad()
                ensureRecording(recorder)
                drainWarmupFrames(recorder, chunkSamples, 5, checkEnrollCancel = true)
                val seg = recordCommandWithVad(recorder, eng, chunkSamples, 9000L, 6000L, checkEnrollCancel = true)
                ensureStopped(recorder)

                if (enrollCancel.get()) break

                if (seg == null || seg.size < VoiceEngine.SAMPLE_RATE) {
                    retries++
                    addLog("⚠️ 第 ${step + 1} 句声音过短或超时，请再念一次（至少 1 秒）")
                    speakSmart("声音有点短，请再念一遍。", eng)
                    if (retries >= 4) {
                        addLog("❌ 多次未检测到有效人声，已取消强化训练")
                        speakSmart("未检测到清晰人声，强化训练已取消。", eng)
                        return
                    }
                    continue
                }

                val emb = eng.extractSpeakerEmbedding(seg)
                if (emb == null) {
                    retries++
                    addLog("⚠️ 声纹特征提取失败，请重试")
                    continue
                }

                // 质量与防污染守门：必须与原始锚点保持最低一致性，防止旁人或外放声混入
                val anchorSim = VoiceprintStore.cosineSimilarity(emb, existing.anchorCentroid)
                val pct = (anchorSim * 100).toInt()
                if (anchorSim < 0.42f) {
                    retries++
                    addLog("⚠️ 第 ${step + 1} 句与「$targetName」原声纹差异过大 ($pct%)，可能受环境噪音干扰，请安静后重念")
                    speakSmart("刚才这句环境干扰有点大，和原声纹差异偏大，请稍微安静一点再念一遍。", eng)
                    if (retries >= 4) {
                        addLog("❌ 多次环境校验未通过，为保护原声纹已取消本次强化")
                        speakSmart("为保护你原有的声纹不被噪音污染，本次强化已取消。", eng)
                        return
                    }
                    continue
                }

                collected.add(emb)
                scores.add(anchorSim)
                eng.playChime(false)
                addLog("✅ 已采集强化第 ${step + 1}/3 句（与锚点一致 ${pct}% · ${"%.1f".format(seg.size.toFloat() / VoiceEngine.SAMPLE_RATE)}秒）")
                step++
            }

            if (enrollCancel.get()) {
                addLog("⏹ 声纹强化训练已手动取消")
                return
            }

            if (collected.isNotEmpty()) {
                val updated = VoiceprintStore.reinforceProfile(this, targetName, collected)
                val avgPct = (scores.average() * 100).toInt()
                if (updated != null) {
                    addLog("🎉 声纹强化完成：「$targetName」新增 ${collected.size} 条多场景原型（锚点均值 ${avgPct}% · 当前共 ${updated.manualCount} 手动 + ${updated.learnedCount} 自学）")
                    speakSmart("${targetName}的多场景声纹强化已经完成，现在一共有${updated.totalPrototypes}条声纹原型，远近轻声都会更准啦。", eng)
                }
            }
        } catch (e: Exception) {
            addLog("❌ 声纹强化异常：${e.message}")
        } finally {
            enrolling = false
            enrollHintText = ""
            ensureRecording(recorder)
            onStatusChanged?.invoke()
        }
    }

    private fun runEnrollmentFlow(recorder: AudioRecord, eng: VoiceEngine, req: EnrollRequest, chunkSamples: Int) {
        if (!eng.speakerReady) {
            addLog("❌ 声纹模型未加载，无法录入")
            return
        }
        enrolling = true
        interruptRequested.set(false)
        eng.resetSpeechCancel()
        val wk = primaryWakeLabel()
        val prompts = listOf(
            "$wk，今天天气怎么样",
            "$wk，帮我把台式机开机",
            "$wk，开启二十分钟番茄钟"
        )
        val collected = mutableListOf<FloatArray>()
        try {
            recorder.stop()
            val roleZh = if (req.role == "owner") "主人" else "成员"
            enrollHintText = "正在为「${req.name}」录入声纹，请先保持环境安静（暂停视频/音箱），跟着念 3 句话..."
            updateState("🛡️ 声纹录入中：${req.name} (0/3)")
            speakSmart("开始为${req.name}录入声纹，建议先暂停周围视频，一共三句话，听到提示音后自然朗读。", eng)

            var step = 0
            var retries = 0
            while (step < prompts.size && loopActive.get() && !enrollCancel.get()) {
                val phrase = prompts[step]
                enrollHintText = "第 ${step + 1}/3 句：请自然念出「$phrase」"
                updateState("🎙️ 录入 ${req.name} (${step + 1}/3)：$phrase")
                addLog("🎙️ [声纹 ${step + 1}/3] 请朗读：「$phrase」")

                eng.playChime(true)
                eng.resetVad()
                recorder.startRecording()
                val seg = recordCommandWithVad(recorder, eng, chunkSamples, 9000L, 5500L, checkEnrollCancel = true)
                recorder.stop()

                if (enrollCancel.get()) break

                if (seg == null || seg.size < VoiceEngine.SAMPLE_RATE) {
                    retries++
                    addLog("⚠️ 第 ${step + 1} 句声音过短或超时，请再念一次（至少 1 秒）")
                    speakSmart("声音有点短，请再念一遍。", eng)
                    if (retries >= 4) {
                        addLog("❌ 多次未检测到有效人声，已取消录入")
                        speakSmart("未检测到清晰人声，声纹录入已取消。", eng)
                        return
                    }
                    continue
                }

                val emb = eng.extractSpeakerEmbedding(seg)
                if (emb == null) {
                    retries++
                    addLog("⚠️ 声纹特征提取失败，请重试")
                    continue
                }
                collected.add(emb)
                eng.playChime(false)
                addLog("✅ 已采集第 ${step + 1}/3 句声纹样本（${"%.1f".format(seg.size.toFloat() / VoiceEngine.SAMPLE_RATE)}秒）")
                step++
                if (step < prompts.size) {
                    speakSmart("第 $step 句已记录，请念下一句。", eng)
                }
            }

            if (enrollCancel.get()) {
                addLog("⏹ 声纹录入已手动取消")
                return
            }

            if (collected.size == 3) {
                val s01 = VoiceprintStore.cosineSimilarity(collected[0], collected[1])
                val s12 = VoiceprintStore.cosineSimilarity(collected[1], collected[2])
                val s02 = VoiceprintStore.cosineSimilarity(collected[0], collected[2])
                val avgConsistency = (s01 + s12 + s02) / 3f
                val pct = (avgConsistency * 100).toInt()
                VoiceprintStore.upsertProfile(this, req.name, req.role, collected)
                if (avgConsistency < 0.48f) {
                    addLog("⚠️ 声纹已录入：「${req.name}」($roleZh)，但 3 句一致性偏低 ($pct%)，建议暂停视频/音箱后重录！")
                    speakSmart("${req.name}的声纹已录入，但周围环境声偏大，一致性只有百分之 $pct，建议暂停视频后重新录入一次。", eng)
                } else {
                    addLog("🎉 声纹录入完成：「${req.name}」($roleZh)，3 句一致性 $pct%（优质）")
                    speakSmart("${req.name}的声纹已经录入完成，以后听指令时我会自动只认你的声音啦。", eng)
                }
            }
        } catch (e: Exception) {
            addLog("❌ 声纹录入异常：${e.message}")
        } finally {
            enrolling = false
            enrollHintText = ""
            try { recorder.startRecording() } catch (_: Exception) {}
            onStatusChanged?.invoke()
        }
    }

    private fun recordCommandWithVad(
        recorder: AudioRecord,
        eng: VoiceEngine,
        chunkSamples: Int,
        noSpeechTimeoutMs: Long,
        maxTotalMs: Long,
        checkEnrollCancel: Boolean = false
    ): FloatArray? {
        val sr = VoiceEngine.SAMPLE_RATE
        val sBuf = ShortArray(chunkSamples)
        val fBuf = FloatArray(chunkSamples)
        val rawAll = ArrayList<Float>(sr * 4)
        val preRoll = ArrayDeque<FloatArray>(16)
        val startMs = System.currentTimeMillis()
        var speechStarted = false
        var speechStartMs = startMs
        var lastSpeechMs = startMs
        var consecutiveSpeechFrames = 0
        var totalSpeechFrames = 0
        val minCmdSamples = (sr * 35) / 100

        while (loopActive.get() && !interruptRequested.get() && (!checkEnrollCancel || !enrollCancel.get())) {
            val now = System.currentTimeMillis()
            val elapsed = now - startMs
            if (!speechStarted && elapsed > noSpeechTimeoutMs) return null
            if (speechStarted && (now - speechStartMs) > maxTotalMs) break

            val read = recorder.read(sBuf, 0, chunkSamples)
            if (read != chunkSamples) continue
            for (i in 0 until chunkSamples) {
                fBuf[i] = sBuf[i] / 32768.0f
            }

            val speaking = eng.acceptVadChunk(fBuf)
            if (speaking) {
                consecutiveSpeechFrames++
                totalSpeechFrames++
                lastSpeechMs = now
                if (!speechStarted && consecutiveSpeechFrames >= 4) {
                    speechStarted = true
                    speechStartMs = now
                    for (pf in preRoll) {
                        for (x in pf) rawAll.add(x)
                    }
                    preRoll.clear()
                }
            } else {
                consecutiveSpeechFrames = 0
            }

            if (speechStarted) {
                for (i in 0 until chunkSamples) rawAll.add(fBuf[i])
            } else {
                preRoll.addLast(fBuf.copyOf())
                while (preRoll.size > 12) preRoll.removeFirst()
            }

            val seg = eng.popVadSegment()
            if (seg != null) {
                if (seg.size >= minCmdSamples) {
                    return seg
                } else if (elapsed < noSpeechTimeoutMs) {
                    rawAll.clear()
                    speechStarted = false
                    consecutiveSpeechFrames = 0
                    totalSpeechFrames = 0
                    eng.resetVad()
                    continue
                }
            }

            if (speechStarted && (now - lastSpeechMs) > 1300L) {
                if (rawAll.size >= minCmdSamples && totalSpeechFrames >= 6) {
                    break
                }
                if (elapsed < noSpeechTimeoutMs) {
                    rawAll.clear()
                    speechStarted = false
                    consecutiveSpeechFrames = 0
                    totalSpeechFrames = 0
                    eng.resetVad()
                    continue
                }
                break
            }
        }

        val flushed = eng.flushVad()
        if (flushed != null && flushed.size >= minCmdSamples) return flushed
        if (speechStarted && totalSpeechFrames >= 6 && rawAll.size >= minCmdSamples) {
            return FloatArray(rawAll.size) { rawAll[it] }
        }
        return null
    }

    private fun handleTranscriptAndSpeak(
        transcript: String,
        wakeWord: String,
        speaker: VoiceprintStore.MatchResult?,
        eng: VoiceEngine?,
        keepHudForFollowUp: Boolean = false,
        baseCancelSeq: Int = -1
    ): TurnOutcome {
        syncTtsFromCore()
        val res = postAssistantCommand(transcript, wakeWord, speaker)
        val cmdSeq = res.optInt("cancelSeq", -1)
        if (interruptRequested.get() || (baseCancelSeq >= 0 && cmdSeq > baseCancelSeq)) {
            if (!interruptRequested.get()) triggerInterrupt("桌面浮窗退出按钮", notifyCore = false)
            postVoiceState("idle", wakeWord, "", "", null)
            return TurnOutcome(spokeReply = false, followUpEligible = false)
        }
        if (res.optBoolean("canceled", false)) {
            addLog("👋 收到退出指令，已安静退回待机")
            return TurnOutcome(spokeReply = false, followUpEligible = false)
        }
        if (res.optBoolean("silent", false)) {
            addLog("🔒 中枢已按严格声纹策略静默拦截")
            return TurnOutcome(spokeReply = false, followUpEligible = false)
        }
        val reply = res.optString("reply", "")
        val route = res.optString("route", "")
        val followUpOk = res.optBoolean("followUpEligible", true)
        val memTurns = res.optInt("memoryTurns", 0)
        if (reply.isNotBlank()) {
            val memTag = if (memTurns > 1) " · 记忆${memTurns}轮" else ""
            addLog("🤖 [$route$memTag] $reply")
            updateState("🔊 播报中（${getTtsLabelShort()}）：$reply")

            // SSE 断连时才开启 200ms 轻量取消序号兜底轮询，SSE 在线时零额外 HTTP 轮询开销
            val cancelPollActive = AtomicBoolean(true)
            val seqToWatch = if (baseCancelSeq >= 0) baseCancelSeq else cmdSeq
            val cancelPoller = if (seqToWatch >= 0 && !sseConnected) {
                Thread({
                    while (cancelPollActive.get() && loopActive.get() && !interruptRequested.get()) {
                        try { Thread.sleep(200L) } catch (_: Exception) { break }
                        if (!cancelPollActive.get() || interruptRequested.get()) break
                        val cur = fetchCancelSeq()
                        if (cur > seqToWatch) {
                            triggerInterrupt("桌面浮窗退出按钮(实时校对)", notifyCore = false)
                            break
                        }
                    }
                }, "DeskVoiceCancelGuard").apply {
                    isDaemon = true
                    start()
                }
            } else null

            try {
                speakSmart(reply, eng)
            } finally {
                cancelPollActive.set(false)
                try { cancelPoller?.interrupt() } catch (_: Exception) {}
            }

            if (isCanceledAgainstTurn(seqToWatch)) {
                postVoiceState("idle", wakeWord, "", "", null)
                return TurnOutcome(spokeReply = false, followUpEligible = false)
            }

            if (!(keepHudForFollowUp && followUpOk)) {
                // 语音播报真实结束后 120ms 立即同步收起浮窗，消除“话音已落窗口还挂着”的割裂感
                val endWait = System.currentTimeMillis() + 120L
                while (System.currentTimeMillis() < endWait && !interruptRequested.get()) {
                    try { Thread.sleep(30L) } catch (_: Exception) {}
                }
                postVoiceState("idle", wakeWord, "", "", null)
            }
            return TurnOutcome(spokeReply = true, followUpEligible = followUpOk && !interruptRequested.get())
        } else {
            addLog("⚠️ Desk Core 无回复")
            postVoiceState("idle", wakeWord, "", "", speaker)
            return TurnOutcome(spokeReply = false, followUpEligible = false)
        }
    }

    private fun syncVoicePrefsFromCore() {
        try {
            val conn = (URL("${getCoreUrl()}/api/voice/config").openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = 450
                readTimeout = 550
                applyCoreAuth(this)
            }
            try {
                if (conn.responseCode in 200..299) {
                    val txt = BufferedReader(InputStreamReader(conn.inputStream, Charsets.UTF_8)).use { it.readText() }
                    val v = JSONObject(txt).optJSONObject("voice") ?: return
                    val fu = v.optBoolean("followUpEnabled", true)
                    val fuSec = v.optInt("followUpSec", 5).coerceIn(3, 10)
                    val duck = v.optBoolean("autoDuckPcMedia", false)
                    val sp = getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
                    if (fu != getFollowUpEnabled() || fuSec != getFollowUpSec() || duck != getAutoDuckEnabled()) {
                        sp.edit()
                            .putBoolean(KEY_FOLLOW_UP, fu)
                            .putInt(KEY_FOLLOW_UP_SEC, fuSec)
                            .putBoolean(KEY_AUTO_DUCK, duck)
                            .apply()
                        onStatusChanged?.invoke()
                    }
                }
            } finally {
                conn.disconnect()
            }
        } catch (_: Exception) {}
    }

    private fun pushVoicePrefsToCore() {
        try {
            val payload = JSONObject().apply {
                put("followUpEnabled", getFollowUpEnabled())
                put("followUpSec", getFollowUpSec())
                put("autoDuckPcMedia", getAutoDuckEnabled())
            }
            httpPostJson("${getCoreUrl()}/api/voice/config", payload, 3000)
        } catch (e: Exception) {
            Log.w(TAG, "pushVoicePrefsToCore failed: ${e.message}")
        }
    }

    private fun postVoiceDuck(action: String) {
        try {
            val resp = httpPostJson("${getCoreUrl()}/api/voice/duck", JSONObject().apply { put("action", action) }, 2200)
            val obj = JSONObject(resp)
            if (action == "begin" && obj.optBoolean("ducked", false)) {
                val title = obj.optString("title", "").trim()
                addLog("🔇 已暂避电脑媒体${if (title.isNotEmpty()) "（$title）" else ""}，说完自动恢复")
            } else if (action == "end" && obj.optBoolean("restored", false)) {
                addLog("▶️ 已自动恢复电脑媒体播放")
            }
        } catch (_: Exception) {}
    }

    private fun syncTtsFromCore() {
        try {
            val conn = (URL("${getCoreUrl()}/api/tts/config").openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = 900
                readTimeout = 1000
                applyCoreAuth(this)
            }
            try {
                if (conn.responseCode in 200..299) {
                    val txt = BufferedReader(InputStreamReader(conn.inputStream, Charsets.UTF_8)).use { it.readText() }
                    val tts = JSONObject(txt).optJSONObject("tts") ?: return
                    val p = tts.optString("provider", DEFAULT_TTS_PROVIDER)
                    val v = tts.optString("edgeVoice", DEFAULT_TTS_VOICE)
                    val r = tts.optString("edgeRate", DEFAULT_TTS_RATE)
                    val sp = getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
                    val changed = p != getTtsProvider() || v != getTtsVoice() || r != getTtsRate()
                    if (changed) {
                        sp.edit()
                            .putString(KEY_TTS_PROVIDER, if (p == "offline") "offline" else "edge")
                            .putString(KEY_TTS_VOICE, v)
                            .putString(KEY_TTS_RATE, r)
                            .apply()
                        onStatusChanged?.invoke()
                    }
                }
            } finally {
                conn.disconnect()
            }
        } catch (_: Exception) {}
    }

    private fun pushTtsToCore() {
        try {
            val payload = JSONObject().apply {
                put("provider", getTtsProvider())
                put("edgeVoice", getTtsVoice())
                put("edgeRate", getTtsRate())
            }
            httpPostJson("${getCoreUrl()}/api/tts/config", payload, 3000)
            addLog("🔊 语音音色已切换：${getTtsLabelShort()} (${getTtsRate()})")
        } catch (e: Exception) {
            addLog("⚠️ 音色已存本地，同步中枢失败：${e.message}")
        }
    }

    private fun syncPolicyFromCore(): String {
        val local = getVoiceprintPolicy()
        return try {
            val conn = (URL("${getCoreUrl()}/api/voice/policy").openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = 450
                readTimeout = 550
                applyCoreAuth(this)
            }
            try {
                if (conn.responseCode in 200..299) {
                    val txt = BufferedReader(InputStreamReader(conn.inputStream, Charsets.UTF_8)).use { it.readText() }
                    val remote = JSONObject(txt).optString("policy", "")
                    if (remote in listOf("tiered", "strict", "identify")) {
                        if (remote != local) {
                            getSharedPreferences(PREFS_NAME, MODE_PRIVATE).edit().putString(KEY_VP_POLICY, remote).apply()
                            onStatusChanged?.invoke()
                        }
                        return remote
                    }
                }
            } finally {
                conn.disconnect()
            }
            local
        } catch (_: Exception) {
            local
        }
    }

    private fun pushPolicyToCore(policy: String) {
        try {
            val payload = JSONObject().apply { put("policy", policy) }
            httpPostJson("${getCoreUrl()}/api/voice/policy", payload, 3000)
            val label = when (policy) {
                "strict" -> "严格模式（仅认主人）"
                "identify" -> "仅识别身份（不拦截）"
                else -> "分级权限（高危控机仅认主人）"
            }
            addLog("🛡️ 声纹策略已同步：$label")
        } catch (e: Exception) {
            addLog("⚠️ 策略已存本地，同步至中枢失败：${e.message}")
        }
    }

    private fun postAskReply(
        askId: String,
        answered: Boolean,
        text: String,
        reason: String,
        speaker: VoiceprintStore.MatchResult?
    ) {
        try {
            val payload = JSONObject().apply {
                put("askId", askId)
                put("answered", answered)
                put("text", text)
                put("reason", reason)
                if (speaker != null) put("speaker", speaker.toJson())
            }
            httpPostJson("${getCoreUrl()}/api/voice/ask/reply", payload, 4000, throwOnHttpError = false)
        } catch (e: Exception) {
            Log.w(TAG, "postAskReply failed: ${e.message}")
        }
    }

    private fun postVoiceState(
        state: String,
        wakeWord: String,
        transcript: String,
        reply: String,
        speaker: VoiceprintStore.MatchResult?
    ) {
        try {
            val payload = JSONObject().apply {
                put("state", state)
                put("wakeWord", wakeWord)
                put("transcript", transcript)
                put("reply", reply)
                if (speaker != null) put("speaker", speaker.toJson())
            }
            httpPostJson("${getCoreUrl()}/api/voice/state", payload, 3000)
        } catch (e: Exception) {
            Log.w(TAG, "postVoiceState failed: ${e.message}")
        }
    }

    private fun postAssistantCommand(
        text: String,
        wakeWord: String,
        speaker: VoiceprintStore.MatchResult?
    ): JSONObject {
        return try {
            val payload = JSONObject().apply {
                put("text", text)
                put("wakeWord", wakeWord)
                if (speaker != null) put("speaker", speaker.toJson())
            }
            val resp = httpPostJson("${getCoreUrl()}/api/assistant/command", payload, 38000, trackForInterrupt = true, throwOnHttpError = false)
            val obj = if (resp.isNotBlank()) JSONObject(resp) else JSONObject()
            if (obj.optBoolean("authError", false)) {
                addLog("🔐 Desk Core 访问口令无效 (401)，请在底部填写正确的 DESK_CORE_TOKEN")
                return JSONObject().apply {
                    put("ok", false)
                    put("followUpEligible", false)
                    put("reply", "中枢访问口令校验失败，请在小七语音底部填写正确的口令。")
                    put("route", "auth-error")
                }
            }
            obj
        } catch (e: Exception) {
            addLog("❌ 连接 Desk Core 失败：${e.message}")
            JSONObject().apply {
                put("ok", false)
                put("followUpEligible", false)
                put("reply", "连接本机桌面中枢失败，请检查 Desk Core 是否已运行。")
                put("route", "offline")
            }
        }
    }

    private fun httpPostJson(
        urlStr: String,
        body: JSONObject,
        timeoutMs: Int,
        trackForInterrupt: Boolean = false,
        throwOnHttpError: Boolean = true
    ): String {
        val conn = (URL(urlStr).openConnection() as HttpURLConnection).apply {
            requestMethod = "POST"
            connectTimeout = 4000
            readTimeout = timeoutMs
            doOutput = true
            setRequestProperty("Content-Type", "application/json; charset=utf-8")
            applyCoreAuth(this)
        }
        if (trackForInterrupt) activeHttpConns.add(conn)
        try {
            OutputStreamWriter(conn.outputStream, Charsets.UTF_8).use { it.write(body.toString()) }
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val text = if (stream != null) {
                BufferedReader(InputStreamReader(stream, Charsets.UTF_8)).use { it.readText() }
            } else ""
            if (throwOnHttpError && code !in 200..299) {
                if (code == 401) throw IllegalStateException("HTTP 401 访问口令无效")
                throw IllegalStateException("HTTP $code ${text.take(80)}")
            }
            return text
        } finally {
            if (trackForInterrupt) activeHttpConns.remove(conn)
            conn.disconnect()
        }
    }

    private fun stopLoop() {
        loopActive.set(false)
        interruptRequested.set(true)
        engine?.stopSpeaking()
        for (c in activeHttpConns) {
            try { c.disconnect() } catch (_: Exception) {}
        }
        activeHttpConns.clear()
        try { activeSseConn?.disconnect() } catch (_: Exception) {}
        try { workerThread?.join(1500) } catch (_: Exception) {}
        workerThread = null
        cancelSseThread = null
        try { wakeLock?.release() } catch (_: Exception) {}
        wakeLock = null
        running = false
        enrolling = false
    }

    override fun onDestroy() {
        stopLoop()
        try { ttsExecutor.shutdownNow() } catch (_: Exception) {}
        try { duckExecutor.shutdownNow() } catch (_: Exception) {}
        super.onDestroy()
    }
}
