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
import java.util.Date
import java.util.Locale
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean

/**
 * 24 小时后台离线唤醒前台服务（foregroundServiceType = microphone）
 * 状态机：LISTENING_WAKE -> RECORDING_COMMAND (Silero VAD 自动静音断句) -> ASR -> Desk Core AI 大脑 -> 离线 TTS 播报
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
        const val EXTRA_TEXT = "text"

        const val PREFS_NAME = "desk_voice_prefs"
        const val KEY_CORE_URL = "core_url"
        const val KEY_THRESHOLD = "kws_threshold"
        const val KEY_SPEAKER_ID = "tts_speaker_id"
        const val DEFAULT_CORE_URL = "http://127.0.0.1:8890"

        @Volatile
        var running = false
            private set

        @Volatile
        var currentStateText = "未启动"
            private set

        val logs = CopyOnWriteArrayList<String>()
        var onStatusChanged: (() -> Unit)? = null

        fun addLog(msg: String) {
            val ts = SimpleDateFormat("HH:mm:ss", Locale.getDefault()).format(Date())
            logs.add(0, "[$ts] $msg")
            while (logs.size > 40) logs.removeAt(logs.size - 1)
            onStatusChanged?.invoke()
        }

        fun updateState(txt: String) {
            currentStateText = txt
            onStatusChanged?.invoke()
        }
    }

    private val loopActive = AtomicBoolean(false)
    private val manualTrigger = AtomicBoolean(false)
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
                stopLoop()
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
                return START_NOT_STICKY
            }
            ACTION_MANUAL_TRIGGER -> {
                if (running) {
                    manualTrigger.set(true)
                    addLog("👆 手动触发一次指令聆听")
                }
                return START_STICKY
            }
            ACTION_SPEAK_TEST -> {
                val txt = intent.getStringExtra(EXTRA_TEXT) ?: "你好呀，我是小七，离线语音唤醒与播报已经准备就绪。"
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
                        handleTranscriptAndSpeak(txt, "小七小七", eng)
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

        startForegroundCompat("正在加载小七离线语音模型...")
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
            .setContentTitle("小七语音 · 24h 离线唤醒")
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
            .setContentTitle("小七语音 · 24h 离线唤醒")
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
            description = "24 小时离线监听唤醒词「小七小七」并联动 Desk Core"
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

    private fun getSpeakerId(): Int {
        val sp = getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
        return sp.getInt(KEY_SPEAKER_ID, 10)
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

            val sr = VoiceEngine.SAMPLE_RATE
            val minBuf = AudioRecord.getMinBufferSize(
                sr,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT
            )
            val bufBytes = maxOf(minBuf * 2, sr * 2) // 至少 1 秒缓冲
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

            val chunkSamples = 512 // 32ms，与 Silero VAD 窗口完美对齐
            val shortBuf = ShortArray(chunkSamples)
            val floatBuf = FloatArray(chunkSamples)

            recorder.startRecording()
            updateState("🟢 正在后台监听「小七小七」")
            updateNotification("正在监听唤醒词「小七小七 / 你好小七」")
            addLog("🟢 已开启 24h 离线监听（唤醒词：小七小七 / 你好小七）")

            try {
                while (loopActive.get()) {
                    val read = recorder.read(shortBuf, 0, chunkSamples)
                    if (read <= 0) continue
                    for (i in 0 until read) {
                        floatBuf[i] = shortBuf[i] / 32768.0f
                    }
                    val frame = if (read == chunkSamples) floatBuf else floatBuf.copyOf(read)

                    val triggeredManually = manualTrigger.getAndSet(false)
                    val detectedKw = if (triggeredManually) "小七小七" else eng.feedKws(frame)

                    if (detectedKw != null) {
                        addLog("✨ 唤醒命中：「$detectedKw」")
                        updateState("🎙️ 正在聆听指令...")
                        updateNotification("已唤醒，正在聆听你的指令...")
                        postVoiceState("listening", detectedKw, "正在聆听指令…", "")

                        // 暂停麦克风播放叮咚提示音，避免自身回声干扰
                        recorder.stop()
                        eng.playChime(true)
                        eng.resetVad()
                        eng.resetKws()
                        recorder.startRecording()

                        // 录制用户口令并由 Silero VAD 自动静音断句
                        val recorded = recordCommandWithVad(recorder, eng, chunkSamples)
                        if (recorded != null && recorded.size >= sr / 4) {
                            recorder.stop()
                            eng.playChime(false)
                            updateState("🧠 离线识别与思考中...")
                            val t0 = System.currentTimeMillis()
                            val transcript = eng.transcribeOffline(recorded)
                            val asrMs = System.currentTimeMillis() - t0
                            addLog("📝 识别(${asrMs}ms)：$transcript")

                            if (transcript.isNotBlank()) {
                                handleTranscriptAndSpeak(transcript, detectedKw, eng)
                            } else {
                                addLog("🫧 未识别到有效指令")
                                postVoiceState("idle", detectedKw, "", "")
                            }
                            eng.resetKws()
                            recorder.startRecording()
                        } else {
                            addLog("⏳ 超时未检测到说话")
                            postVoiceState("idle", detectedKw, "", "")
                        }

                        updateState("🟢 正在后台监听「小七小七」")
                        updateNotification("正在监听唤醒词「小七小七 / 你好小七」")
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
                updateState("已停止监听")
            }
        }, "DeskVoiceLoop")
        workerThread?.start()
    }

    /**
     * 使用 Silero VAD 自动检测开口与说完停顿，最多录 8 秒；若 4.5 秒内未开口则自动超时返回
     */
    private fun recordCommandWithVad(recorder: AudioRecord, eng: VoiceEngine, chunkSamples: Int): FloatArray? {
        val sr = VoiceEngine.SAMPLE_RATE
        val sBuf = ShortArray(chunkSamples)
        val fBuf = FloatArray(chunkSamples)
        val rawAll = ArrayList<Float>(sr * 4)
        val startMs = System.currentTimeMillis()
        var speechStarted = false
        var lastSpeechMs = startMs

        while (loopActive.get()) {
            val now = System.currentTimeMillis()
            val elapsed = now - startMs
            if (!speechStarted && elapsed > 4500L) return null
            if (elapsed > 8500L) break

            val read = recorder.read(sBuf, 0, chunkSamples)
            if (read != chunkSamples) continue
            for (i in 0 until chunkSamples) {
                val v = sBuf[i] / 32768.0f
                fBuf[i] = v
                rawAll.add(v)
            }

            val speaking = eng.acceptVadChunk(fBuf)
            if (speaking) {
                speechStarted = true
                lastSpeechMs = now
            }

            // Silero VAD 切出完整语段即刻结束录音
            val seg = eng.popVadSegment()
            if (seg != null && seg.size >= sr / 4) {
                return seg
            }

            // 备选静音兜底：说过话后静默超过 1.1 秒立即收尾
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

    private fun handleTranscriptAndSpeak(transcript: String, wakeWord: String, eng: VoiceEngine?) {
        val res = postAssistantCommand(transcript, wakeWord)
        val reply = res.optString("reply", "")
        val route = res.optString("route", "")
        if (reply.isNotBlank()) {
            addLog("🤖 [$route] $reply")
            updateState("🔊 播报中：$reply")
            eng?.speakBlocking(reply, getSpeakerId())
        } else {
            addLog("⚠️ Desk Core 无回复")
            postVoiceState("idle", wakeWord, "", "")
        }
    }

    private fun postVoiceState(state: String, wakeWord: String, transcript: String, reply: String) {
        try {
            val payload = JSONObject().apply {
                put("state", state)
                put("wakeWord", wakeWord)
                put("transcript", transcript)
                put("reply", reply)
            }
            httpPostJson("${getCoreUrl()}/api/voice/state", payload, 3000)
        } catch (e: Exception) {
            Log.w(TAG, "postVoiceState failed: ${e.message}")
        }
    }

    private fun postAssistantCommand(text: String, wakeWord: String): JSONObject {
        return try {
            val payload = JSONObject().apply {
                put("text", text)
                put("wakeWord", wakeWord)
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
    }

    override fun onDestroy() {
        stopLoop()
        super.onDestroy()
    }
}
