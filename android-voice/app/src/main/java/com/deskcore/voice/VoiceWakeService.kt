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
 * 24 小时后台离线唤醒 + 离线声纹纯净听写 + 中英双语唤醒词热更新与声学校准前台服务
 * 低功耗设计：安静环境下仅做极轻量 RMS 能量门限监测 + 环形预缓冲；检测到声音才唤醒单线程 KWS
 * 抗干扰设计：开启「仅听已录入声纹」后，聆听阶段使用实时 CAM++ 早停 + 滑动窗口声纹提纯，自动剔除旁人说话与外放视频人声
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
        const val KEY_VP_THRESHOLD = "vp_threshold"
        const val KEY_VP_POLICY = "vp_policy"
        const val KEY_VP_PURE_LISTEN = "vp_pure_listen"
        const val KEY_WAKE_WORDS = "wake_words_raw"
        const val KEY_WAKE_SCREEN = "wake_screen_on_kws"
        const val KEY_LEARNED_KW_RULES = "learned_kw_rules_json"
        const val DEFAULT_CORE_URL = "http://127.0.0.1:8890"
        const val DEFAULT_VP_THRESHOLD = 0.55f
        const val DEFAULT_VP_POLICY = "tiered"
        const val DEFAULT_WAKE_WORDS = "小七小七, 你好小七"

        private const val RMS_ENERGY_GATE = 0.0065f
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

        fun saveLearnedRule(context: Context, wakeWord: String, tokenSeq: String) {
            val key = wakeWord.trim()
            val seq = tokenSeq.trim()
            if (key.isEmpty() || seq.isEmpty()) return
            val map = loadLearnedRules(context)
            val existingKey = map.keys.firstOrNull { it.equals(key, ignoreCase = true) } ?: key
            val list = map.getOrPut(existingKey) { mutableListOf() }
            list.removeAll { it == seq }
            list.add(0, seq)
            while (list.size > 3) list.removeAt(list.size - 1)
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
                val txt = intent.getStringExtra(EXTRA_TEXT) ?: "你好呀，我是小七，离线语音唤醒与声纹识别已经准备就绪。"
                Thread {
                    val eng = engine
                    if (eng != null && eng.isReady) {
                        eng.resetSpeechCancel()
                        addLog("🔊 测试播报：$txt")
                        eng.speakBlocking(txt, getSpeakerId())
                    } else {
                        addLog("⚠️ 离线引擎尚未就绪，请先启动监听")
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
                addLog("🎯 准备声学校准唤醒词：「$target」")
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

        startForegroundCompat("正在加载小七离线语音与声纹模型...")
        if (!running) {
            startLoop()
        }
        return START_STICKY
    }

    private fun pickTargetWordForCalibration(rawInput: String): String {
        val items = rawInput.split(Regex("[\r\n,，;；/]+"))
            .map { it.trim() }
            .filter { it.isNotEmpty() && !it.contains("@") }
        // 优先挑出包含英文字母的最后一个唤醒词（如 Gemini），否则取最后一个词
        val enItem = items.lastOrNull { it.any { c -> c in 'a'..'z' || c in 'A'..'Z' } }
        return enItem ?: items.lastOrNull() ?: "小七小七"
    }

    private fun applyKeywordsHotReload(raw: String) {
        val conv = keywordConverter ?: PinyinKeywordConverter(assets).also { keywordConverter = it }
        try {
            val learned = loadLearnedRules(this)
            val res = conv.convertUserInput(raw, learned)
            if (res.keywordsFileContent.isBlank()) {
                addLog("❌ 未解析出有效唤醒词，请至少输入 2 个汉字或英文词")
                return
            }
            activeWakeWordsDisplay = res.activeDisplayWords.joinToString(" / ")
            for (w in res.warnings) addLog("⚠️ $w")
            val eng = engine
            if (eng != null && eng.isReady) {
                eng.reloadKeywords(res.keywordsFileContent, getKwsThreshold())
                val cnt = VoiceprintStore.loadAll(this).size
                updateState("🟢 低功耗监听中「${primaryWakeLabel()}」${if (cnt > 0) " · 声纹已启用($cnt)" else ""}")
                updateNotification("正在低功耗监听「$activeWakeWordsDisplay」")
                addLog("🎯 唤醒词已热更新生效：$activeWakeWordsDisplay（共 ${res.totalRulesCount} 组双语音素规则）")
                Log.i(TAG, "Active KWS rules (${res.totalRulesCount}): ${res.keywordsFileContent.lines().joinToString(" | ")}")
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
        val sp = getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
        return sp.getBoolean(KEY_WAKE_SCREEN, true)
    }

    private fun getPureListenEnabled(): Boolean {
        val sp = getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
        return sp.getBoolean(KEY_VP_PURE_LISTEN, true)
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

    /**
     * 零 CPU 后台 SSE 订阅：监听网页端点击「⏹ 停止」按钮下发的 cancel 事件，20ms 内掐断本机播报
     */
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
            .setContentTitle("小七语音 · 24h 离线唤醒与声纹")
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
        val sp = getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
        return sp.getFloat(KEY_THRESHOLD, 0.22f)
    }

    private fun getVpThreshold(): Float {
        val sp = getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
        return sp.getFloat(KEY_VP_THRESHOLD, DEFAULT_VP_THRESHOLD)
    }

    private fun getVoiceprintPolicy(): String {
        val sp = getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
        val v = sp.getString(KEY_VP_POLICY, DEFAULT_VP_POLICY) ?: DEFAULT_VP_POLICY
        return if (v in listOf("tiered", "strict", "identify")) v else DEFAULT_VP_POLICY
    }

    private fun getSpeakerId(): Int {
        val sp = getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
        return sp.getInt(KEY_SPEAKER_ID, 10)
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
                Log.i(TAG, "Init KWS rules (${kwRes.totalRulesCount}): ${kwRes.keywordsFileContent.lines().joinToString(" | ")}")
                eng.initAll(kwRes.keywordsFileContent, getKwsThreshold()) { step ->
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
            addLog("🟢 已开启 24h 低功耗离线监听（唤醒词：$activeWakeWordsDisplay，已录声纹：$profCount）")

            try {
                while (loopActive.get()) {
                    // 优先处理声纹录入请求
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

                    // 优先处理唤醒词声学校准请求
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
                                val preRoll = ringFrames.toList().takeLast(16)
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

                        // 瞬间触发点亮屏幕 + SSE 四边流光聆听动画
                        wakeScreenBriefly()
                        addLog("✨ 唤醒命中：「$detectedKw」${if (pureListen) "（声纹纯净听写中）" else ""}")
                        updateState(if (pureListen) "🎙️ 正在聆听（仅收已录入声纹）..." else "🎙️ 正在聆听指令...")
                        updateNotification("已唤醒，正在聆听你的指令...")
                        postVoiceState("listening", detectedKw, if (pureListen) "正在聆听（仅识别已录入声纹）…" else "正在聆听指令…", "", null)

                        recorder.stop()
                        eng.playChime(true)
                        eng.resetVad()
                        eng.resetKws()

                        // 聆听指令期间按硬件能力尝试开启降噪，减少空调/音箱底噪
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
     * 唤醒词声学校准流程：录制用户亲口念一遍的目标唤醒词（如 Gemini），用同一套 KWS 模型反推出真实音素并热加载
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
            eng.speakBlocking(speakPrompt, getSpeakerId())

            if (enrollCancel.get()) return
            eng.playChime(true)
            eng.resetVad()
            recorder.startRecording()
            val seg = recordCommandWithVad(recorder, eng, chunkSamples, 6500L, 3800L)
            recorder.stop()
            if (enrollCancel.get()) return

            if (seg == null || seg.size < VoiceEngine.SAMPLE_RATE / 4) {
                addLog("⚠️ 未检测到清晰人声，唤醒词校准已取消")
                eng.speakBlocking("没有听清你的声音，请安静一点再试一次。", getSpeakerId())
                return
            }

            eng.playChime(false)
            updateState("🧠 正在提取「$targetWord」真实声学音素...")
            val tokens = eng.extractKwsTokens(seg)
            if (tokens.size < 2) {
                addLog("⚠️ 提取音素过短（${tokens.joinToString(" ")}），请稍微拉长清晰再念一次")
                eng.speakBlocking("音素有点短，请稍微清晰一点再试一次。", getSpeakerId())
                return
            }

            val seqStr = tokens.joinToString(" ")
            saveLearnedRule(this, targetWord, seqStr)
            applyKeywordsHotReload(getRawWakeWords())
            val selfHit = eng.verifyKwsHitsSamples(seg)
            addLog("🎉 已学会你的「$targetWord」发音：$seqStr（回放自测：${if (selfHit != null) "秒命中「$selfHit」✅" else "已载入规则"}）")
            eng.speakBlocking("发音校准成功，现在直接喊就行啦。", getSpeakerId())
        } catch (e: Exception) {
            addLog("❌ 唤醒词校准异常：${e.message}")
        } finally {
            enrolling = false
            enrollHintText = ""
            try { recorder.startRecording() } catch (_: Exception) {}
            onStatusChanged?.invoke()
        }
    }

    /**
     * 带实时 CAM++ 声纹门控的指令录制：
     *   - 若已录声纹说话后紧接着出现视频/旁人说话（无静音停顿），实时 CAM++ 窗口在 1.1s 内发现说话人切换，立即截断不再傻等 8 秒；
     *   - 若刚唤醒时先撞上一段纯视频/旁人语音，自动丢弃该非录入段，继续等待真正已录入成员开口。
     */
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
        val winSamples = sr // 1.0s 实时声纹滑窗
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

            // 实时 CAM++ 声纹监测：每 0.45s 校验最近 1.0s 音频是否为已录入声纹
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
                        // 主人/已录入成员已经说完，后续全是视频或旁人声音 -> 立刻截断停止录音！
                        break
                    }
                }
            }

            // 若 VAD 切出独立语句：校验是否属于已录入声纹；若只是背景视频抢话，丢弃后继续等主人说
            val seg = eng.popVadSegment()
            if (seg != null && seg.size >= sr / 4) {
                if (seg.size >= (sr * 6) / 10) {
                    val emb = eng.extractSpeakerEmbedding(seg)
                    val m = VoiceprintStore.matchAgainst(profiles, emb, realtimeThresh, ownerOnly = ownerOnly)
                    if (m.verified || enrolledDetected) {
                        return seg
                    } else {
                        // 丢弃抢话的非录入语音段，清空缓存继续等待已录入成员开口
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

    /**
     * 录音后滑动窗口 CAM++ 声纹精细提纯：
     *   - 短句（<= 1.35s）整体校验（必要时拼唤醒词辅助）避免切伤短口令（如“下一首”、“静音”）；
     *   - 较长或混入旁人/视频尾音的片段，用 1.0s 窗口 + 0.32s 步长 + 自适应峰值门槛精准剔除非录入声纹片段。
     */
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

        // 短指令（<= 1.35s）不做切片裁剪，直接整段校验（太短时借助刚喊出的唤醒词声纹联合判定）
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

        val win = sr // 1.0s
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
            // 整段兜底复核一次，防止极短有效语音跨窗被稀释
            val wholeEmb = eng.extractSpeakerEmbedding(audio)
            val wholeMatch = VoiceprintStore.matchAgainst(profiles, wholeEmb, vpThreshold, ownerOnly = ownerOnly)
            if (wholeMatch.verified) {
                return PurifyResult(audio, wholeMatch, origSec, origSec, filtered = false)
            }
            val bestScore = max(peak, wholeMatch.score)
            val rejected = wholeMatch.copy(score = bestScore, verified = false)
            return PurifyResult(FloatArray(0), rejected, origSec, 0f, filtered = true)
        }

        // 自适应门槛：保底 >= vpThreshold，同时若有高置信度峰值则收紧尾部过渡窗，防止视频声粘连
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
            eng.speakBlocking("开始为${req.name}录入声纹，建议先暂停周围视频，一共三句话，听到提示音后自然朗读。", getSpeakerId())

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
                    eng.speakBlocking("声音有点短，请再念一遍。", getSpeakerId())
                    if (retries >= 4) {
                        addLog("❌ 多次未检测到有效人声，已取消录入")
                        eng.speakBlocking("未检测到清晰人声，声纹录入已取消。", getSpeakerId())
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
                    eng.speakBlocking("第 $step 句已记录，请念下一句。", getSpeakerId())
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
                    addLog("⚠️ 声纹已录入：「${req.name}」($roleZh)，但 3 句一致性偏低 ($pct%)，建议暂停视频/音箱后重录以获得最佳纯净过滤效果！")
                    eng.speakBlocking("${req.name}的声纹已录入，但周围环境声偏大，一致性只有百分之 $pct，建议暂停视频后重新录入一次效果会更精准。", getSpeakerId())
                } else {
                    addLog("🎉 声纹录入完成：「${req.name}」($roleZh)，3 句一致性 $pct%（优质）")
                    eng.speakBlocking("${req.name}的声纹已经录入完成，以后听指令时我会自动只认你的声音啦。", getSpeakerId())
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
            updateState("🔊 播报中：$reply")
            eng?.speakBlocking(reply, getSpeakerId())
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
