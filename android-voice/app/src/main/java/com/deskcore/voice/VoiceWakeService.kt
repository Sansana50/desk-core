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
 * 24 小时后台离线唤醒 + 离线声纹鉴权前台服务（foregroundServiceType = microphone）
 * 低功耗设计：安静环境下仅做极轻量 RMS 能量门限监测 + 环形预缓冲；检测到声音才唤醒单线程 KWS
 * 状态机：LOW_POWER_LISTEN -> KWS_WAKE -> RECORD_COMMAND (Silero VAD) -> CAM++ 声纹校验 -> Paraformer ASR -> Desk Core AI 大脑 -> VITS TTS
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

        const val EXTRA_TEXT = "text"
        const val EXTRA_SPEAKER_NAME = "speaker_name"
        const val EXTRA_SPEAKER_ROLE = "speaker_role"
        const val EXTRA_POLICY = "policy"

        const val PREFS_NAME = "desk_voice_prefs"
        const val KEY_CORE_URL = "core_url"
        const val KEY_THRESHOLD = "kws_threshold"
        const val KEY_SPEAKER_ID = "tts_speaker_id"
        const val KEY_VP_THRESHOLD = "vp_threshold"
        const val KEY_VP_POLICY = "vp_policy"
        const val DEFAULT_CORE_URL = "http://127.0.0.1:8890"
        const val DEFAULT_VP_THRESHOLD = 0.55f
        const val DEFAULT_VP_POLICY = "tiered"

        // RMS 低功耗门限（~ -44 dBFS，轻声说话即触发，安静环境几乎 0 CPU）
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
    private val pendingEnroll = AtomicReference<EnrollRequest?>(null)
    private var workerThread: Thread? = null
    private var engine: VoiceEngine? = null
    private var wakeLock: PowerManager.WakeLock? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        createNotificationChannel()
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
                        addLog("🔊 测试播报：$txt")
                        eng.speakBlocking(txt, getSpeakerId())
                    } else {
                        addLog("⚠️ 离线引擎尚未就绪，请先启动监听")
                    }
                }.start()
                return START_STICKY
            }
            ACTION_RUN_TEXT -> {
                val txt = intent.getStringExtra(EXTRA_TEXT) ?: ""
                if (txt.isNotBlank()) {
                    Thread {
                        val eng = engine
                        handleTranscriptAndSpeak(txt, "小七小七", null, eng)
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

    private fun startForegroundCompat(contentText: String) {
        val openIntent = PendingIntent.getActivity(
            this, 0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val notif: Notification = NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("小七语音 · 24h 离线唤醒与声纹")
            .setContentText(contentText)
            .setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setOngoing(true)
            .setSilent(true)
            .setContentIntent(openIntent)
            .build()

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
        } else {
            startForeground(NOTIF_ID, notif)
        }
    }

    private fun updateNotification(contentText: String) {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val openIntent = PendingIntent.getActivity(
            this, 0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val notif = NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("小七语音 · 24h 离线唤醒与声纹")
            .setContentText(contentText)
            .setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setOngoing(true)
            .setSilent(true)
            .setContentIntent(openIntent)
            .build()
        nm.notify(NOTIF_ID, notif)
    }

    private fun createNotificationChannel() {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val ch = NotificationChannel(CHANNEL_ID, "小七离线语音监听", NotificationManager.IMPORTANCE_LOW).apply {
            description = "24 小时低功耗离线监听唤醒词「小七小七」并校验声纹"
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
            val eng = VoiceEngine(assets)
            engine = eng
            try {
                eng.initAll(getKwsThreshold()) { step ->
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

            // 启动时与 Desk Core 同步一次声纹策略
            syncPolicyFromCore()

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

            val chunkSamples = 512 // 32ms，与 Silero VAD 对齐
            val shortBuf = ShortArray(chunkSamples)
            val floatBuf = FloatArray(chunkSamples)

            // 预缓冲环形队列：保存最近 ~1.5 秒音频（48 帧），兼顾防吞字 + 唤醒词声纹拼接增强
            val maxRingFrames = 48
            val ringFrames = ArrayDeque<FloatArray>(maxRingFrames + 2)
            // KWS 批量聚合缓冲（4 帧 = 128ms 送一次 KWS，降低 JNI 调度 CPU）
            val kwsBatch = ArrayList<Float>(chunkSamples * 5)
            var kwsActive = false
            var lastVoiceEnergyMs = 0L

            recorder.startRecording()
            val profCount = VoiceprintStore.loadAll(this).size
            updateState("🟢 低功耗监听中「小七小七」${if (profCount > 0) " · 声纹已启用($profCount)" else ""}")
            updateNotification("正在低功耗监听「小七小七 / 你好小七」")
            addLog("🟢 已开启 24h 低功耗离线监听（唤醒词：小七小七 / 你好小七，已录声纹：$profCount）")

            try {
                while (loopActive.get()) {
                    // 优先处理声纹录入请求（复用同一 AudioRecord，杜绝麦克风冲突）
                    val req = pendingEnroll.getAndSet(null)
                    if (req != null) {
                        runEnrollmentFlow(recorder, eng, req, chunkSamples)
                        ringFrames.clear()
                        kwsBatch.clear()
                        kwsActive = false
                        eng.resetKws()
                        val cnt = VoiceprintStore.loadAll(this).size
                        updateState("🟢 低功耗监听中「小七小七」${if (cnt > 0) " · 声纹已启用($cnt)" else ""}")
                        updateNotification("正在低功耗监听「小七小七 / 你好小七」")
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
                    var detectedKw: String? = if (triggeredManually) "小七小七" else null

                    if (detectedKw == null) {
                        val rms = calcRms(frameCopy, read)
                        if (rms >= RMS_ENERGY_GATE) {
                            lastVoiceEnergyMs = now
                            if (!kwsActive) {
                                // 从低功耗休眠切入活跃态：先把前 512ms（16 帧）预缓冲喂进 KWS，不丢第一个字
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
                                // 静默超过 2.2 秒，退回低功耗门限态
                                kwsActive = false
                                kwsBatch.clear()
                                eng.resetKws()
                            }
                        }

                        // 每凑满 128ms (2048 采样) 批量送一次 KWS
                        if (kwsActive && kwsBatch.size >= chunkSamples * 4) {
                            val feedArr = FloatArray(kwsBatch.size) { kwsBatch[it] }
                            kwsBatch.clear()
                            detectedKw = eng.feedKws(feedArr)
                        }
                    }

                    if (detectedKw != null) {
                        // 保存刚喊唤醒词的 ~1.4s 音频用于短指令声纹增强（手动触发时不拼接）
                        val wakeSnippet = if (!triggeredManually) flattenFrames(ringFrames.toList().takeLast(44)) else FloatArray(0)
                        ringFrames.clear()
                        kwsBatch.clear()
                        kwsActive = false

                        addLog("✨ 唤醒命中：「$detectedKw」")
                        updateState("🎙️ 正在聆听指令...")
                        updateNotification("已唤醒，正在聆听你的指令...")
                        postVoiceState("listening", detectedKw, "正在聆听指令…", "", null)

                        // 暂停麦克风播放叮咚提示音，避免回声干扰
                        recorder.stop()
                        eng.playChime(true)
                        eng.resetVad()
                        eng.resetKws()
                        recorder.startRecording()

                        // 录制指令并由 Silero VAD 自动静音断句
                        val recorded = recordCommandWithVad(recorder, eng, chunkSamples, 4500L, 8500L)
                        if (recorded != null && recorded.size >= sr / 4) {
                            recorder.stop()
                            eng.playChime(false)

                            // 1) 同步策略并做离线声纹识别（若已录入至少 1 个声纹）
                            val policy = syncPolicyFromCore()
                            val enrolledList = VoiceprintStore.loadAll(this)
                            var matchResult: VoiceprintStore.MatchResult? = null
                            if (eng.speakerReady && enrolledList.isNotEmpty()) {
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

                            // 2) 严格模式在本地端即刻拦截非主人（零 ASR/AI 开销，完全静默防视频误触发）
                            if (policy == "strict" && matchResult != null && matchResult.enrolledCount > 0 && !matchResult.isOwner) {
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

                                if (transcript.isNotBlank()) {
                                    handleTranscriptAndSpeak(transcript, detectedKw, matchResult, eng)
                                } else {
                                    addLog("🫧 未识别到有效指令")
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
                        updateState("🟢 低功耗监听中「小七小七」${if (cnt > 0) " · 声纹已启用($cnt)" else ""}")
                        updateNotification("正在低功耗监听「小七小七 / 你好小七」")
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
     * 拼接声纹分析用音频：指令已超过 1.8 秒直接用指令；太短时拼入刚喊的唤醒词以提升准确度
     */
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
     * 三句引导式声纹录入（在监听主线程中执行，零麦克风抢占）
     */
    private fun runEnrollmentFlow(recorder: AudioRecord, eng: VoiceEngine, req: EnrollRequest, chunkSamples: Int) {
        if (!eng.speakerReady) {
            addLog("❌ 声纹模型未加载，无法录入")
            return
        }
        enrolling = true
        val prompts = listOf(
            "小七小七，今天天气怎么样",
            "小七小七，帮我把台式机开机",
            "小七小七，开启二十分钟番茄钟"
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

    /**
     * 使用 Silero VAD 自动检测开口与说完停顿
     */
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

        while (loopActive.get() && !enrollCancel.get()) {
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
            val resp = httpPostJson("${getCoreUrl()}/api/assistant/command", payload, 38000)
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

    private fun httpPostJson(urlStr: String, body: JSONObject, timeoutMs: Int): String {
        val conn = (URL(urlStr).openConnection() as HttpURLConnection).apply {
            requestMethod = "POST"
            connectTimeout = 4000
            readTimeout = timeoutMs
            doOutput = true
            setRequestProperty("Content-Type", "application/json; charset=utf-8")
        }
        try {
            OutputStreamWriter(conn.outputStream, Charsets.UTF_8).use { it.write(body.toString()) }
            val stream = if (conn.responseCode in 200..299) conn.inputStream else conn.errorStream
            return BufferedReader(InputStreamReader(stream, Charsets.UTF_8)).use { it.readText() }
        } finally {
            conn.disconnect()
        }
    }

    private fun stopLoop() {
        loopActive.set(false)
        try { workerThread?.join(1500) } catch (_: Exception) {}
        workerThread = null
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
