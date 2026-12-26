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
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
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
import kotlin.math.sqrt

/**
 * 24 小时后台离线唤醒 + 离线声纹鉴权 + 自定义中文唤醒词热更新前台服务（foregroundServiceType = microphone）
 * 低功耗设计：安静环境下仅做极轻量 RMS 能量门限监测 + 环形预缓冲；检测到声音才唤醒单线程 KWS
 * 状态机：LOW_POWER_LISTEN -> KWS_WAKE (毫秒级 SSE 动画 + 可选亮屏) -> RECORD_COMMAND (Silero VAD) -> CAM++ 声纹 -> Paraformer ASR -> Desk Core -> VITS TTS -> 平滑退场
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
        const val ACTION_INTERRUPT = "com.deskcore.voice.INTERRUPT"

        const val EXTRA_TEXT = "text"
        const val EXTRA_SPEAKER_NAME = "speaker_name"
        const val EXTRA_SPEAKER_ROLE = "speaker_role"
        const val EXTRA_POLICY = "policy"
        const val EXTRA_KEYWORDS = "keywords"

        const val PREFS_NAME = "desk_voice_prefs"
        const val KEY_CORE_URL = "core_url"
        const val KEY_THRESHOLD = "kws_threshold"
        const val KEY_SPEAKER_ID = "tts_speaker_id"
        const val KEY_VP_THRESHOLD = "vp_threshold"
        const val KEY_VP_POLICY = "vp_policy"
        const val KEY_WAKE_WORDS = "wake_words_raw"
        const val KEY_WAKE_SCREEN = "wake_screen_on_kws"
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
    }

    private data class EnrollRequest(val name: String, val role: String)

    private val loopActive = AtomicBoolean(false)
    private val manualTrigger = AtomicBoolean(false)
    private val enrollCancel = AtomicBoolean(false)
    private val interruptRequested = AtomicBoolean(false)
    private val pendingEnroll = AtomicReference<EnrollRequest?>(null)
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
                addLog("⏹ 已请求取消声纹录入")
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

    private fun applyKeywordsHotReload(raw: String) {
        val conv = keywordConverter ?: PinyinKeywordConverter(assets).also { keywordConverter = it }
        try {
            val res = conv.convertUserInput(raw)
            if (res.keywordsFileContent.isBlank()) {
                addLog("❌ 未解析出有效唤醒词，请至少输入 2 个汉字（如：小七小七）")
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
                addLog("🎯 唤醒词已热更新生效：$activeWakeWordsDisplay（共 ${res.totalRulesCount} 组音素规则）")
                val preview = res.keywordsFileContent.lines().joinToString(" | ")
                Log.i(TAG, "Active KWS tokens: $preview")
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
                        readTimeout = 0 // 阻塞等待 SSE 推送，空闲 0 CPU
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
            description = "24 小时低功耗离线监听自定义中文唤醒词并校验声纹"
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
        return sp.getFloat(KEY_THRESHOLD, 0.25f)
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

    private fun calcRms(buf: FloatArray, len: Int): Float {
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
                val kwRes = conv.convertUserInput(getRawWakeWords())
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

                        // 瞬间触发点亮屏幕 + SSE 四边流光聆听动画
                        wakeScreenBriefly()
                        addLog("✨ 唤醒命中：「$detectedKw」")
                        updateState("🎙️ 正在聆听指令...")
                        updateNotification("已唤醒，正在聆听你的指令...")
                        postVoiceState("listening", detectedKw, "正在聆听指令…", "", null)

                        recorder.stop()
                        eng.playChime(true)
                        eng.resetVad()
                        eng.resetKws()
                        recorder.startRecording()

                        val recorded = recordCommandWithVad(recorder, eng, chunkSamples, 4500L, 8500L)
                        if (interruptRequested.get()) {
                            addLog("⏹ 聆听已手动中止")
                            postVoiceState("idle", detectedKw, "", "", null)
                        } else if (recorded != null && recorded.size >= sr / 4) {
                            recorder.stop()
                            eng.playChime(false)

                            val policy = syncPolicyFromCore()
                            val enrolledList = VoiceprintStore.loadAll(this)
                            var matchResult: VoiceprintStore.MatchResult? = null
                            if (eng.speakerReady && enrolledList.isNotEmpty() && !interruptRequested.get()) {
                                updateState("🛡️ 正在比对离线声纹...")
                                val tSpk = System.currentTimeMillis()
                                val combinedForVp = buildVoiceprintAudio(wakeSnippet, recorded)
                                val emb = eng.extractSpeakerEmbedding(combinedForVp)
                                matchResult = VoiceprintStore.match(this, emb, getVpThreshold())
                                val spkMs = System.currentTimeMillis() - tSpk
                                val pct = (matchResult.score * 100).toInt()
                                val badge = when {
                                    matchResult.isOwner -> "👑 主人"
                                    matchResult.verified -> "👤 ${matchResult.name}"
                                    else -> "🫧 访客"
                                }
                                addLog("🛡️ 声纹(${spkMs}ms)：$badge (${pct}%, 策略=$policy)")
                            }

                            if (interruptRequested.get()) {
                                postVoiceState("idle", detectedKw, "", "", null)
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
                                val transcript = eng.transcribeOffline(recorded)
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
                            addLog("⏳ 超时未检测到说话")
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
            enrollHintText = "正在为「${req.name}」录入声纹，请跟着念 3 句话..."
            updateState("🛡️ 声纹录入中：${req.name} (0/3)")
            eng.speakBlocking("开始为${req.name}录入声纹，一共三句话，听到提示音后自然朗读即可。", getSpeakerId())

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
                val seg = recordCommandWithVad(recorder, eng, chunkSamples, 9000L, 6500L)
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
                VoiceprintStore.upsertProfile(this, req.name, req.role, collected)
                addLog("🎉 声纹录入完成：「${req.name}」($roleZh)，3 句一致性 ${(avgConsistency * 100).toInt()}%")
                eng.speakBlocking("${req.name}的声纹已经录入完成，以后我就能听出你的声音啦。", getSpeakerId())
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
            // 若未被中途打断，留 1.4 秒给用户扫一眼字幕再优雅收起四边流光与语音浮窗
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
