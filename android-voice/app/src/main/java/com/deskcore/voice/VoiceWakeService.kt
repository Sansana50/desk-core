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
import java.util.concurrent.CopyOnWriteArrayList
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
        const val ACTION_ENROLL_CANCEL = "com.deskcore.voice.ENROLL_CANCEL"
        const val ACTION_SYNC_POLICY = "com.deskcore.voice.SYNC_POLICY"
        const val ACTION_SYNC_TTS = "com.deskcore.voice.SYNC_TTS"
        const val ACTION_UPDATE_KEYWORDS = "com.deskcore.voice.UPDATE_KEYWORDS"
        const val ACTION_CALIBRATE_WAKE_WORD = "com.deskcore.voice.CALIBRATE_WAKE_WORD"
        const val ACTION_CLEAR_LEARNED_KW = "com.deskcore.voice.CLEAR_LEARNED_KW"
        const val ACTION_INTERRUPT = "com.deskcore.voice.INTERRUPT"

        const val EXTRA_TEXT = "text"
        const val EXTRA_SPEAKER_NAME = "speaker_name"
        const val EXTRA_SPEAKER_ROLE = "speaker_role"
        const val EXTRA_POLICY = "policy"
        const val EXTRA_KEYWORDS = "keywords"
        const val EXTRA_CALIBRATE_WORD = "calibrate_word"

        const val PREFS_NAME = "desk_voice_prefs"
        const val KEY_CORE_URL = "core_url"
        const val KEY_THRESHOLD = "kws_threshold"
        const val KEY_SPEAKER_ID = "tts_speaker_id"
        const val KEY_TTS_PROVIDER = "tts_provider"
        const val KEY_TTS_VOICE = "tts_edge_voice"
        const val KEY_TTS_RATE = "tts_edge_rate"
        const val KEY_VP_THRESHOLD = "vp_threshold"
        const val KEY_VP_POLICY = "vp_policy"
        const val KEY_VP_PURE_LISTEN = "vp_pure_listen"
        const val KEY_WAKE_WORDS = "wake_words_raw"
        const val KEY_WAKE_SCREEN = "wake_screen_on_kws"
        const val KEY_LEARNED_KW_RULES = "learned_kw_rules_json"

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
    private val pendingCalibrateWord = AtomicReference<String?>(null)
    private var workerThread: Thread? = null
    private var cancelSseThread: Thread? = null
    @Volatile
    private var activeHttpConn: HttpURLConnection? = null
    @Volatile
    private var activeSseConn: HttpURLConnection? = null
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
                Thread {
                    val eng = engine
                    if (eng != null && eng.isReady) {
                        interruptRequested.set(false)
                        eng.resetSpeechCancel()
                        addLog("🔊 试听音色（${getTtsLabelShort()}）：$txt")
                        speakSmart(txt, eng)
                    } else {
                        addLog("⚠️ 语音引擎尚未就绪，请先启动监听")
                    }
                }.start()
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
            ACTION_ENROLL_CANCEL -> {
                enrollCancel.set(true)
                pendingEnroll.set(null)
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

    private fun triggerInterrupt(source: String, notifyCore: Boolean) {
        interruptRequested.set(true)
        enrollCancel.set(true)
        engine?.stopSpeaking()
        try { activeHttpConn?.disconnect() } catch (_: Exception) {}
        activeHttpConn = null
        addLog("⏹ 已打断当前语音交互（来源：$source）")
        val cnt = VoiceprintStore.loadAll(this).size
        if (running) {
            updateState("🟢 低功耗监听中「${primaryWakeLabel()}」${if (cnt > 0) " · 声纹已启用($cnt)" else ""}")
        }
        if (notifyCore) {
            Thread {
                try {
                    httpPostJson("${getCoreUrl()}/api/voice/state", JSONObject().apply { put("state", "idle") }, 2000)
                } catch (_: Exception) {}
            }.start()
        }
    }

    private fun startCancelSseWatcher() {
        cancelSseThread = Thread({
            while (loopActive.get()) {
                var conn: HttpURLConnection? = null
                try {
                    conn = (URL("${getCoreUrl()}/api/voice/stream").openConnection() as HttpURLConnection).apply {
                        requestMethod = "GET"
                        connectTimeout = 4000
                        readTimeout = 0
                        setRequestProperty("Accept", "text/event-stream")
                    }
                    activeSseConn = conn
                    if (conn.responseCode in 200..299) {
                        BufferedReader(InputStreamReader(conn.inputStream, Charsets.UTF_8)).use { br ->
                            while (loopActive.get()) {
                                val line = br.readLine() ?: break
                                if (line.trim() == "event: cancel") {
                                    triggerInterrupt("桌面浮窗停止按钮", notifyCore = false)
                                }
                            }
                        }
                    }
                } catch (_: Exception) {
                } finally {
                    try { conn?.disconnect() } catch (_: Exception) {}
                    if (activeSseConn === conn) activeSseConn = null
                }
                if (loopActive.get()) {
                    try { Thread.sleep(3000L) } catch (_: Exception) {}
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
    private fun speakSmart(text: String, eng: VoiceEngine?) {
        if (eng == null || text.isBlank() || interruptRequested.get()) return
        val provider = getTtsProvider()
        if (provider == "edge") {
            val voice = getTtsVoice()
            val rate = getTtsRate()
            val mp3 = fetchEdgeTtsMp3(text, voice, rate)
            if (interruptRequested.get()) return
            if (mp3 != null && mp3.size > 256) {
                val ok = eng.speakMp3Blocking(mp3)
                if (ok || interruptRequested.get()) return
            }
            if (!interruptRequested.get()) {
                addLog("🫧 Edge 语音暂不可用，已自动回退平板离线音色")
            }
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
            }
            activeHttpConn = conn
            val payload = JSONObject().apply {
                put("text", text)
                put("voice", voice)
                put("rate", rate)
            }
            OutputStreamWriter(conn.outputStream, Charsets.UTF_8).use { it.write(payload.toString()) }
            if (conn.responseCode in 200..299) {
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
            if (activeHttpConn === conn) activeHttpConn = null
            try { conn?.disconnect() } catch (_: Exception) {}
        }
    }

    private fun startLoop() {
        running = true
        loopActive.set(true)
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
                        val cnt = VoiceprintStore.loadAll(this).size
                        updateState("🟢 低功耗监听中「${primaryWakeLabel()}」${if (cnt > 0) " · 声纹已启用($cnt)" else ""}")
                        updateNotification("正在低功耗监听「$activeWakeWordsDisplay」")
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
                        val wakeSnippet = if (!triggeredManually) flattenFrames(ringFrames.toList().takeLast(44)) else FloatArray(0)
                        ringFrames.clear()
                        kwsBatch.clear()
                        kwsActive = false
                        interruptRequested.set(false)
                        eng.resetSpeechCancel()

                        val policy = syncPolicyFromCore()
                        val enrolledList = VoiceprintStore.loadAll(this)
                        val vpThreshold = getVpThreshold()
                        val pureListen = getPureListenEnabled() && eng.speakerReady && enrolledList.isNotEmpty()
                        val ownerOnlyFilter = (policy == "strict") && enrolledList.any { it.role == "owner" }

                        wakeScreenBriefly()
                        addLog("✨ 唤醒命中：「$detectedKw」${if (pureListen) "（声纹纯净听写中）" else ""}")
                        updateState(if (pureListen) "🎙️ 正在聆听（仅收已录入声纹）..." else "🎙️ 正在聆听指令...")
                        updateNotification("已唤醒，正在聆听你的指令...")
                        postVoiceState("listening", detectedKw, if (pureListen) "正在聆听（仅识别已录入声纹）…" else "正在聆听指令…", "", null)

                        recorder.stop()
                        eng.playChime(true)
                        eng.resetVad()
                        eng.resetKws()

                        var nsEffect: NoiseSuppressor? = null
                        try {
                            if (NoiseSuppressor.isAvailable()) {
                                nsEffect = NoiseSuppressor.create(recorder.audioSessionId)?.apply { enabled = true }
                            }
                        } catch (_: Exception) {}

                        recorder.startRecording()
                        val recorded = try {
                            if (pureListen) {
                                recordCommandWithVoiceprintGuard(
                                    recorder = recorder,
                                    eng = eng,
                                    chunkSamples = chunkSamples,
                                    noSpeechTimeoutMs = 4800L,
                                    maxTotalMs = 8000L,
                                    profiles = enrolledList,
                                    vpThreshold = vpThreshold,
                                    ownerOnly = ownerOnlyFilter
                                )
                            } else {
                                recordCommandWithVad(recorder, eng, chunkSamples, 4500L, 8500L)
                            }
                        } finally {
                            try { nsEffect?.enabled = false; nsEffect?.release() } catch (_: Exception) {}
                        }

                        if (interruptRequested.get()) {
                            addLog("⏹ 聆听已手动中止")
                            postVoiceState("idle", detectedKw, "", "", null)
                        } else if (recorded != null && recorded.size >= sr / 4) {
                            recorder.stop()
                            eng.playChime(false)

                            var audioForAsr = recorded
                            var matchResult: VoiceprintStore.MatchResult? = null
                            var blockedByPureFilter = false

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

                            if (interruptRequested.get()) {
                                postVoiceState("idle", detectedKw, "", "", null)
                                eng.resetKws()
                                recorder.startRecording()
                            } else if (blockedByPureFilter) {
                                postVoiceState("idle", detectedKw, "", "", matchResult)
                                eng.resetKws()
                                recorder.startRecording()
                            } else if (policy == "strict" && matchResult != null && matchResult.enrolledCount > 0 && !matchResult.isOwner) {
                                addLog("🔒 严格模式：非主人声音，已静默忽略")
                                postVoiceState("idle", detectedKw, "", "", matchResult)
                                eng.resetKws()
                                recorder.startRecording()
                            } else {
                                updateState("🧠 离线识别与思考中...")
                                val t0 = System.currentTimeMillis()
                                val transcript = eng.transcribeOffline(audioForAsr)
                                val asrMs = System.currentTimeMillis() - t0
                                addLog("📝 识别(${asrMs}ms)：$transcript")

                                if (transcript.isNotBlank() && !interruptRequested.get()) {
                                    handleTranscriptAndSpeak(transcript, detectedKw, matchResult, eng)
                                } else {
                                    if (transcript.isBlank()) addLog("🫧 未识别到有效指令")
                                    postVoiceState("idle", detectedKw, "", "", matchResult)
                                }
                                eng.resetKws()
                                recorder.startRecording()
                            }
                        } else {
                            addLog(if (pureListen) "🫧 超时未检测到已录入声纹说话" else "⏳ 超时未检测到说话")
                            postVoiceState("idle", detectedKw, "", "", null)
                        }

                        val cnt = VoiceprintStore.loadAll(this).size
                        updateState("🟢 低功耗监听中「${primaryWakeLabel()}」${if (cnt > 0) " · 声纹已启用($cnt)" else ""}")
                        updateNotification("正在低功耗监听「$activeWakeWordsDisplay」")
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
            val seg = recordCommandWithVad(recorder, eng, chunkSamples, 6500L, 3800L)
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
        val startMs = System.currentTimeMillis()

        var speechStarted = false
        var speechStartMs = startMs
        var lastSpeechMs = startMs

        var enrolledDetected = false
        var lastEnrolledMs = startMs
        var lastCheckSamples = 0
        val winSamples = sr
        val checkStepSamples = (sr * 0.45f).toInt()
        val realtimeThresh = (vpThreshold - 0.06f).coerceIn(0.42f, 0.72f)

        while (loopActive.get() && !enrollCancel.get() && !interruptRequested.get()) {
            val now = System.currentTimeMillis()
            val elapsed = now - startMs
            if (!speechStarted && elapsed > noSpeechTimeoutMs) return null
            if (!enrolledDetected && elapsed > noSpeechTimeoutMs + 1600L) break
            if (speechStarted && (now - speechStartMs) > maxTotalMs) break

            val read = recorder.read(sBuf, 0, chunkSamples)
            if (read != chunkSamples) continue
            for (i in 0 until chunkSamples) {
                val v = sBuf[i] / 32768.0f
                fBuf[i] = v
                rawAll.add(v)
            }

            val speaking = eng.acceptVadChunk(fBuf)
            if (speaking) {
                if (!speechStarted) speechStartMs = now
                speechStarted = true
                lastSpeechMs = now
            }

            if (rawAll.size >= winSamples && rawAll.size - lastCheckSamples >= checkStepSamples) {
                lastCheckSamples = rawAll.size
                val startIdx = rawAll.size - winSamples
                val tail = FloatArray(winSamples) { rawAll[startIdx + it] }
                if (calcRms(tail) >= 0.007f) {
                    val emb = eng.extractSpeakerEmbedding(tail)
                    val m = VoiceprintStore.matchAgainst(profiles, emb, realtimeThresh, ownerOnly = ownerOnly)
                    if (m.verified) {
                        enrolledDetected = true
                        lastEnrolledMs = now
                    } else if (enrolledDetected && (now - lastEnrolledMs) >= 1150L) {
                        break
                    }
                }
            }

            val seg = eng.popVadSegment()
            if (seg != null && seg.size >= sr / 4) {
                if (seg.size >= (sr * 6) / 10) {
                    val emb = eng.extractSpeakerEmbedding(seg)
                    val m = VoiceprintStore.matchAgainst(profiles, emb, realtimeThresh, ownerOnly = ownerOnly)
                    if (m.verified || enrolledDetected) {
                        return seg
                    } else {
                        rawAll.clear()
                        lastCheckSamples = 0
                        speechStarted = false
                        eng.resetVad()
                        continue
                    }
                } else {
                    return seg
                }
            }

            if (speechStarted && (now - lastSpeechMs) > 950L) {
                break
            }
        }

        if (rawAll.size >= sr / 4) {
            return FloatArray(rawAll.size) { rawAll[it] }
        }
        val flushed = eng.flushVad()
        if (flushed != null && flushed.size >= sr / 4) return flushed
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
                val seg = recordCommandWithVad(recorder, eng, chunkSamples, 9000L, 5500L)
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
        maxTotalMs: Long
    ): FloatArray? {
        val sr = VoiceEngine.SAMPLE_RATE
        val sBuf = ShortArray(chunkSamples)
        val fBuf = FloatArray(chunkSamples)
        val rawAll = ArrayList<Float>(sr * 4)
        val startMs = System.currentTimeMillis()
        var speechStarted = false
        var speechStartMs = startMs
        var lastSpeechMs = startMs

        while (loopActive.get() && !enrollCancel.get() && !interruptRequested.get()) {
            val now = System.currentTimeMillis()
            val elapsed = now - startMs
            if (!speechStarted && elapsed > noSpeechTimeoutMs) return null
            if (speechStarted && (now - speechStartMs) > maxTotalMs) break

            val read = recorder.read(sBuf, 0, chunkSamples)
            if (read != chunkSamples) continue
            for (i in 0 until chunkSamples) {
                val v = sBuf[i] / 32768.0f
                fBuf[i] = v
                rawAll.add(v)
            }

            val speaking = eng.acceptVadChunk(fBuf)
            if (speaking) {
                if (!speechStarted) speechStartMs = now
                speechStarted = true
                lastSpeechMs = now
            }

            val seg = eng.popVadSegment()
            if (seg != null && seg.size >= sr / 4) {
                return seg
            }

            if (speechStarted && (now - lastSpeechMs) > 1100L) {
                break
            }
        }

        val flushed = eng.flushVad()
        if (flushed != null && flushed.size >= sr / 4) return flushed
        if (speechStarted && rawAll.size >= sr / 3) {
            return FloatArray(rawAll.size) { rawAll[it] }
        }
        return null
    }

    private fun handleTranscriptAndSpeak(
        transcript: String,
        wakeWord: String,
        speaker: VoiceprintStore.MatchResult?,
        eng: VoiceEngine?
    ) {
        syncTtsFromCore()
        val res = postAssistantCommand(transcript, wakeWord, speaker)
        if (interruptRequested.get()) {
            postVoiceState("idle", wakeWord, "", "", null)
            return
        }
        if (res.optBoolean("canceled", false)) {
            addLog("👋 收到退出指令，已安静退回待机")
            return
        }
        if (res.optBoolean("silent", false)) {
            addLog("🔒 中枢已按严格声纹策略静默拦截")
            return
        }
        val reply = res.optString("reply", "")
        val route = res.optString("route", "")
        if (reply.isNotBlank()) {
            addLog("🤖 [$route] $reply")
            updateState("🔊 播报中（${getTtsLabelShort()}）：$reply")
            speakSmart(reply, eng)
            if (!interruptRequested.get()) {
                val endWait = System.currentTimeMillis() + 1400L
                while (System.currentTimeMillis() < endWait && !interruptRequested.get()) {
                    try { Thread.sleep(60L) } catch (_: Exception) {}
                }
            }
            postVoiceState("idle", wakeWord, "", "", null)
        } else {
            addLog("⚠️ Desk Core 无回复")
            postVoiceState("idle", wakeWord, "", "", speaker)
        }
    }

    private fun syncTtsFromCore() {
        try {
            val conn = (URL("${getCoreUrl()}/api/tts/config").openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = 900
                readTimeout = 1000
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
                connectTimeout = 1200
                readTimeout = 1500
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
            val resp = httpPostJson("${getCoreUrl()}/api/assistant/command", payload, 38000, trackForInterrupt = true)
            JSONObject(resp)
        } catch (e: Exception) {
            addLog("❌ 连接 Desk Core 失败：${e.message}")
            JSONObject().apply {
                put("ok", false)
                put("reply", "连接本机桌面中枢失败，请检查 Desk Core 是否已运行。")
                put("route", "offline")
            }
        }
    }

    private fun httpPostJson(urlStr: String, body: JSONObject, timeoutMs: Int, trackForInterrupt: Boolean = false): String {
        val conn = (URL(urlStr).openConnection() as HttpURLConnection).apply {
            requestMethod = "POST"
            connectTimeout = 4000
            readTimeout = timeoutMs
            doOutput = true
            setRequestProperty("Content-Type", "application/json; charset=utf-8")
        }
        if (trackForInterrupt) activeHttpConn = conn
        try {
            OutputStreamWriter(conn.outputStream, Charsets.UTF_8).use { it.write(body.toString()) }
            val stream = if (conn.responseCode in 200..299) conn.inputStream else conn.errorStream
            return BufferedReader(InputStreamReader(stream, Charsets.UTF_8)).use { it.readText() }
        } finally {
            if (trackForInterrupt && activeHttpConn === conn) activeHttpConn = null
            conn.disconnect()
        }
    }

    private fun stopLoop() {
        loopActive.set(false)
        interruptRequested.set(true)
        engine?.stopSpeaking()
        try { activeHttpConn?.disconnect() } catch (_: Exception) {}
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
        super.onDestroy()
    }
}
