package com.deskcore.voice

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Browser
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.AdapterView
import android.widget.ArrayAdapter
import android.widget.Button
import android.widget.EditText
import android.text.InputType
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.SeekBar
import android.widget.Spinner
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URL

/**
 * 小七语音伴侣控制台：管理 24h 低功耗中英双引擎离线唤醒、声学校准发音、微软 Edge 24kHz 自然神经音色切换、
 * 离线声纹纯净听写、Desk Core 防黑屏跳转与实时日志
 */
class MainActivity : AppCompatActivity() {

    private lateinit var tvStatus: TextView
    private lateinit var tvEnrollHint: TextView
    private lateinit var tvLearnedHint: TextView
    private lateinit var tvThreshold: TextView
    private lateinit var tvVpThreshold: TextView
    private lateinit var tvLogs: TextView
    private lateinit var etCoreUrl: EditText
    private lateinit var etCoreToken: EditText
    private lateinit var etWakeWords: EditText
    private lateinit var etMemberName: EditText
    private lateinit var spTtsVoice: Spinner
    private lateinit var spTtsRate: Spinner
    private lateinit var btnToggle: Button
    private lateinit var btnWakeScreen: Button
    private lateinit var btnPureListen: Button
    private lateinit var btnAutoLearn: Button
    private lateinit var btnFollowUp: Button
    private lateinit var btnAutoDuck: Button
    private lateinit var btnCancelEnroll: Button
    private lateinit var btnPolTiered: Button
    private lateinit var btnPolStrict: Button
    private lateinit var btnPolIdentify: Button
    private lateinit var profileListBox: LinearLayout

    private var suppressSpinnerSync = false

    private val permLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { grants ->
        if (grants[Manifest.permission.RECORD_AUDIO] == true) {
            startVoiceService()
        } else {
            VoiceWakeService.addLog("❌ 未授予麦克风权限")
            refreshUi()
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        buildLayout()
        VoiceWakeService.onStatusChanged = { runOnUiThread { refreshUi() } }
        refreshUi()
        ensurePermissionsAndStart()
    }

    override fun onDestroy() {
        VoiceWakeService.onStatusChanged = null
        super.onDestroy()
    }

    private fun dp(v: Int): Int = TypedValue.applyDimension(
        TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), resources.displayMetrics
    ).toInt()

    private fun cardBg(fill: Int, stroke: Int): GradientDrawable = GradientDrawable().apply {
        setColor(fill)
        cornerRadius = dp(12).toFloat()
        setStroke(dp(1), stroke)
    }

    private fun openDeskCoreSmart(forceReloadUrl: Boolean) {
        val url = etCoreUrl.text.toString().trim().ifEmpty { VoiceWakeService.DEFAULT_CORE_URL }.trimEnd('/')
        if (forceReloadUrl) {
            launchBrowserUrl(url)
            return
        }
        Thread {
            var recentlyOpenInBrowser = false
            try {
                val conn = (URL("$url/api/health").openConnection() as HttpURLConnection).apply {
                    requestMethod = "GET"
                    connectTimeout = 500
                    readTimeout = 500
                }
                try {
                    if (conn.responseCode in 200..299) {
                        val txt = BufferedReader(InputStreamReader(conn.inputStream, Charsets.UTF_8)).use { it.readText() }
                        val ago = JSONObject(txt).optInt("lastUiSeenAgoSec", -1)
                        recentlyOpenInBrowser = (ago in 0..900)
                    }
                } finally {
                    conn.disconnect()
                }
            } catch (_: Exception) {}

            runOnUiThread {
                if (recentlyOpenInBrowser && bringExistingBrowserToFront(url)) {
                    return@runOnUiThread
                }
                launchBrowserUrl(url)
            }
        }.start()
    }

    private fun bringExistingBrowserToFront(url: String): Boolean {
        return try {
            val viewIntent = Intent(Intent.ACTION_VIEW, Uri.parse("$url/"))
            val resolved = packageManager.resolveActivity(viewIntent, PackageManager.MATCH_DEFAULT_ONLY)
            val pkg = resolved?.activityInfo?.packageName
                ?.takeIf { it != "android" && it != packageName }
                ?: "mark.via"
            val launch = packageManager.getLaunchIntentForPackage(pkg) ?: return false
            launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED)
            startActivity(launch)
            true
        } catch (_: Exception) {
            false
        }
    }

    private fun launchBrowserUrl(url: String) {
        try {
            val i = Intent(Intent.ACTION_VIEW, Uri.parse("$url/")).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                putExtra(Browser.EXTRA_APPLICATION_ID, packageName)
            }
            startActivity(i)
        } catch (e: Exception) {
            Toast.makeText(this, "未找到可用浏览器：${e.message}", Toast.LENGTH_SHORT).show()
        }
    }

    private fun makeDarkAdapter(labels: List<String>): ArrayAdapter<String> {
        return object : ArrayAdapter<String>(this, android.R.layout.simple_spinner_item, labels) {
            override fun getView(position: Int, convertView: View?, parent: ViewGroup): View {
                val tv = (super.getView(position, convertView, parent) as TextView)
                tv.setTextColor(Color.parseColor("#f1f5f9"))
                tv.textSize = 13f
                tv.setPadding(dp(8), dp(6), dp(8), dp(6))
                return tv
            }

            override fun getDropDownView(position: Int, convertView: View?, parent: ViewGroup): View {
                val tv = (super.getDropDownView(position, convertView, parent) as TextView)
                tv.setBackgroundColor(Color.parseColor("#0f1b33"))
                tv.setTextColor(Color.parseColor("#e2e8f0"))
                tv.textSize = 13.5f
                tv.setPadding(dp(12), dp(10), dp(12), dp(10))
                return tv
            }
        }
    }

    private fun buildLayout() {
        val pageScroll = ScrollView(this).apply {
            setBackgroundColor(Color.parseColor("#070c17"))
            isFillViewport = true
        }
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(18), dp(14), dp(18), dp(16))
        }
        pageScroll.addView(root)

        val title = TextView(this).apply {
            text = "🎙️ 小七语音 · 双语离线唤醒 & 自然神经音色控制台"
            setTextColor(Color.parseColor("#f0f9ff"))
            textSize = 18.5f
            setPadding(0, 0, 0, dp(6))
        }
        root.addView(title)

        tvStatus = TextView(this).apply {
            text = "初始化中..."
            setTextColor(Color.parseColor("#7dd3fc"))
            textSize = 14f
            background = cardBg(Color.parseColor("#111b33"), Color.parseColor("#334e7c"))
            setPadding(dp(12), dp(10), dp(12), dp(10))
        }
        root.addView(tvStatus, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
        ).apply { bottomMargin = dp(10) })

        // 主按钮行
        val btnRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        btnToggle = makeBtn("启动监听", "#0ea5e9") {
            if (VoiceWakeService.running) {
                startService(Intent(this, VoiceWakeService::class.java).apply { action = VoiceWakeService.ACTION_STOP })
            } else {
                ensurePermissionsAndStart()
            }
        }
        val btnManual = makeBtn("🎙️ 直接说指令", "#6366f1") {
            startService(Intent(this, VoiceWakeService::class.java).apply { action = VoiceWakeService.ACTION_MANUAL_TRIGGER })
        }
        val btnInterrupt = makeBtn("⏹ 打断", "#dc2626") {
            startService(Intent(this, VoiceWakeService::class.java).apply { action = VoiceWakeService.ACTION_INTERRUPT })
        }
        val btnSpeak = makeBtn("🔊 试听音色", "#10b981") {
            startService(Intent(this, VoiceWakeService::class.java).apply { action = VoiceWakeService.ACTION_SPEAK_TEST })
        }
        val btnOpenCore = makeBtn("🖥️ 打开中枢", "#334155") {
            openDeskCoreSmart(forceReloadUrl = false)
        }.apply {
            setOnLongClickListener {
                Toast.makeText(this@MainActivity, "正在强制重新加载中枢页面…", Toast.LENGTH_SHORT).show()
                openDeskCoreSmart(forceReloadUrl = true)
                true
            }
        }
        listOf(btnToggle, btnManual, btnInterrupt, btnSpeak, btnOpenCore).forEachIndexed { idx, b ->
            btnRow.addView(b, LinearLayout.LayoutParams(0, dp(40), 1f).apply {
                if (idx > 0) leftMargin = dp(8)
            })
        }
        root.addView(btnRow, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
        ).apply { bottomMargin = dp(10) })

        val sp = getSharedPreferences(VoiceWakeService.PREFS_NAME, MODE_PRIVATE)

        // ==================== 自定义双语唤醒词卡片 ====================
        val kwCard = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = cardBg(Color.parseColor("#0d172c"), Color.parseColor("#2a4a78"))
            setPadding(dp(12), dp(10), dp(12), dp(10))
        }
        kwCard.addView(TextView(this).apply {
            text = "🎯 中英双引擎离线唤醒词（中文 + 独立纯英文 BPE 引擎，原生支持 Gemini / Hey Gemini / Jarvis / Claude）"
            setTextColor(Color.parseColor("#7dd3fc"))
            textSize = 13.5f
            setPadding(0, 0, 0, dp(4))
        })
        val kwRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        etWakeWords = EditText(this).apply {
            setText(sp.getString(VoiceWakeService.KEY_WAKE_WORDS, VoiceWakeService.DEFAULT_WAKE_WORDS))
            hint = "如：小七小七, 你好小七, Gemini, Hey Gemini"
            setTextColor(Color.WHITE)
            setHintTextColor(Color.parseColor("#64748b"))
            textSize = 13.5f
        }
        val btnSaveKw = makeBtn("💾 热生效", "#0284c7") {
            val raw = etWakeWords.text.toString().trim().ifEmpty { VoiceWakeService.DEFAULT_WAKE_WORDS }
            etWakeWords.setText(raw)
            startService(Intent(this, VoiceWakeService::class.java).apply {
                action = VoiceWakeService.ACTION_UPDATE_KEYWORDS
                putExtra(VoiceWakeService.EXTRA_KEYWORDS, raw)
            })
        }
        val btnCalibrateKw = makeBtn("🎙️ 校准发音", "#7c3aed") {
            val raw = etWakeWords.text.toString().trim().ifEmpty { VoiceWakeService.DEFAULT_WAKE_WORDS }
            etWakeWords.setText(raw)
            startService(Intent(this, VoiceWakeService::class.java).apply {
                action = VoiceWakeService.ACTION_CALIBRATE_WAKE_WORD
                putExtra(VoiceWakeService.EXTRA_KEYWORDS, raw)
            })
        }
        val btnResetKw = makeBtn("默认", "#334155") {
            etWakeWords.setText(VoiceWakeService.DEFAULT_WAKE_WORDS)
            startService(Intent(this, VoiceWakeService::class.java).apply {
                action = VoiceWakeService.ACTION_CLEAR_LEARNED_KW
            })
            startService(Intent(this, VoiceWakeService::class.java).apply {
                action = VoiceWakeService.ACTION_UPDATE_KEYWORDS
                putExtra(VoiceWakeService.EXTRA_KEYWORDS, VoiceWakeService.DEFAULT_WAKE_WORDS)
            })
        }
        kwRow.addView(etWakeWords, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        kwRow.addView(btnSaveKw, LinearLayout.LayoutParams(dp(84), dp(36)).apply { leftMargin = dp(6) })
        kwRow.addView(btnCalibrateKw, LinearLayout.LayoutParams(dp(98), dp(36)).apply { leftMargin = dp(6) })
        kwRow.addView(btnResetKw, LinearLayout.LayoutParams(dp(56), dp(36)).apply { leftMargin = dp(6) })
        kwCard.addView(kwRow)

        tvLearnedHint = TextView(this).apply {
            setTextColor(Color.parseColor("#c4b5fd"))
            textSize = 12f
            setPadding(0, dp(3), 0, 0)
            visibility = View.GONE
        }
        kwCard.addView(tvLearnedHint)

        val initThresh = sp.getFloat(VoiceWakeService.KEY_THRESHOLD, 0.22f)
        val threshRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(0, dp(6), 0, dp(2))
        }
        tvThreshold = TextView(this).apply {
            text = "唤醒词阈值：${"%.2f".format(initThresh)}（越小越灵敏，点「热生效」即时应用）"
            setTextColor(Color.parseColor("#94a3b8"))
            textSize = 12f
        }
        btnWakeScreen = makeBtn("💡 唤醒亮屏：开", "#1e3a5f") {
            val cur = sp.getBoolean(VoiceWakeService.KEY_WAKE_SCREEN, true)
            sp.edit().putBoolean(VoiceWakeService.KEY_WAKE_SCREEN, !cur).apply()
            VoiceWakeService.addLog("💡 唤醒自动亮屏已${if (!cur) "开启" else "关闭"}")
            refreshUi()
        }
        threshRow.addView(tvThreshold, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        threshRow.addView(btnWakeScreen, LinearLayout.LayoutParams(dp(132), dp(34)).apply { leftMargin = dp(8) })
        kwCard.addView(threshRow)

        val seek = SeekBar(this).apply {
            max = 50
            progress = ((initThresh - 0.10f) * 100f).toInt().coerceIn(0, 50)
            setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
                override fun onProgressChanged(s: SeekBar?, p: Int, fromUser: Boolean) {
                    val v = 0.10f + p / 100f
                    tvThreshold.text = "唤醒词阈值：${"%.2f".format(v)}（越小越灵敏，点「热生效」即时应用）"
                    sp.edit().putFloat(VoiceWakeService.KEY_THRESHOLD, v).apply()
                }
                override fun onStartTrackingTouch(s: SeekBar?) {}
                override fun onStopTrackingTouch(s: SeekBar?) {}
            })
        }
        kwCard.addView(seek)
        root.addView(kwCard, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
        ).apply { bottomMargin = dp(10) })

        // ==================== 自然神经语音音色卡片 (Edge-TTS 24kHz) ====================
        val ttsCard = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = cardBg(Color.parseColor("#0f172e"), Color.parseColor("#3b4f8c"))
            setPadding(dp(12), dp(10), dp(12), dp(10))
        }
        ttsCard.addView(TextView(this).apply {
            text = "🔊 语音播报音色（微软 Edge 24kHz 自然神经语音 · 免费免 Key · 断网自动回退离线 VITS）"
            setTextColor(Color.parseColor("#a5b4fc"))
            textSize = 13.5f
            setPadding(0, 0, 0, dp(6))
        })
        val ttsRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        spTtsVoice = Spinner(this).apply {
            background = cardBg(Color.parseColor("#162344"), Color.parseColor("#3b5284"))
            adapter = makeDarkAdapter(VoiceWakeService.TTS_VOICE_OPTIONS.map { it.second })
        }
        spTtsRate = Spinner(this).apply {
            background = cardBg(Color.parseColor("#162344"), Color.parseColor("#3b5284"))
            adapter = makeDarkAdapter(VoiceWakeService.TTS_RATE_OPTIONS.map { it.second })
        }
        val btnTestVoiceNow = makeBtn("🔊 试听", "#4f46e5") {
            startService(Intent(this, VoiceWakeService::class.java).apply { action = VoiceWakeService.ACTION_SPEAK_TEST })
        }
        ttsRow.addView(spTtsVoice, LinearLayout.LayoutParams(0, dp(38), 2.2f))
        ttsRow.addView(spTtsRate, LinearLayout.LayoutParams(0, dp(38), 1.0f).apply { leftMargin = dp(8) })
        ttsRow.addView(btnTestVoiceNow, LinearLayout.LayoutParams(dp(84), dp(38)).apply { leftMargin = dp(8) })
        ttsCard.addView(ttsRow)

        val enhanceRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(0, dp(8), 0, 0)
        }
        btnFollowUp = makeBtn("💬 免唤醒追问：开", "#1d4ed8") {
            val cur = sp.getBoolean(VoiceWakeService.KEY_FOLLOW_UP, true)
            sp.edit().putBoolean(VoiceWakeService.KEY_FOLLOW_UP, !cur).apply()
            VoiceWakeService.addLog("💬 AI 说完后免唤醒追问窗口已${if (!cur) "开启" else "关闭"}")
            startService(Intent(this, VoiceWakeService::class.java).apply { action = VoiceWakeService.ACTION_SYNC_VOICE_PREFS })
            refreshUi()
        }
        btnAutoDuck = makeBtn("🔇 唤醒暂避电脑媒体：关", "#1e293b") {
            val cur = sp.getBoolean(VoiceWakeService.KEY_AUTO_DUCK, false)
            sp.edit().putBoolean(VoiceWakeService.KEY_AUTO_DUCK, !cur).apply()
            VoiceWakeService.addLog("🔇 唤醒自动暂停/恢复电脑媒体已${if (!cur) "开启" else "关闭"}")
            startService(Intent(this, VoiceWakeService::class.java).apply { action = VoiceWakeService.ACTION_SYNC_VOICE_PREFS })
            refreshUi()
        }
        enhanceRow.addView(btnFollowUp, LinearLayout.LayoutParams(0, dp(35), 1f))
        enhanceRow.addView(btnAutoDuck, LinearLayout.LayoutParams(0, dp(35), 1.15f).apply { leftMargin = dp(8) })
        ttsCard.addView(enhanceRow)
        root.addView(ttsCard, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
        ).apply { bottomMargin = dp(10) })

        syncSpinnersFromPrefs()
        val onTtsItemSelected = object : AdapterView.OnItemSelectedListener {
            override fun onItemSelected(parent: AdapterView<*>?, view: View?, position: Int, id: Long) {
                if (suppressSpinnerSync) return
                val chosenVoice = VoiceWakeService.TTS_VOICE_OPTIONS.getOrNull(spTtsVoice.selectedItemPosition)?.first
                    ?: VoiceWakeService.DEFAULT_TTS_VOICE
                val chosenRate = VoiceWakeService.TTS_RATE_OPTIONS.getOrNull(spTtsRate.selectedItemPosition)?.first
                    ?: VoiceWakeService.DEFAULT_TTS_RATE
                val editor = sp.edit().putString(VoiceWakeService.KEY_TTS_RATE, chosenRate)
                val prevProvider = sp.getString(VoiceWakeService.KEY_TTS_PROVIDER, VoiceWakeService.DEFAULT_TTS_PROVIDER)
                if (parent === spTtsRate && prevProvider == "openai") {
                    // 仅调整语速时保持网页端已配置的 openai TTS，不反向覆盖为 edge
                } else if (chosenVoice == "offline") {
                    editor.putString(VoiceWakeService.KEY_TTS_PROVIDER, "offline")
                } else {
                    editor.putString(VoiceWakeService.KEY_TTS_PROVIDER, "edge")
                    editor.putString(VoiceWakeService.KEY_TTS_VOICE, chosenVoice)
                }
                editor.apply()
                startService(Intent(this@MainActivity, VoiceWakeService::class.java).apply {
                    action = VoiceWakeService.ACTION_SYNC_TTS
                })
            }
            override fun onNothingSelected(parent: AdapterView<*>?) {}
        }
        spTtsVoice.onItemSelectedListener = onTtsItemSelected
        spTtsRate.onItemSelectedListener = onTtsItemSelected

        // ==================== 声纹识别与纯净听写卡片 ====================
        val vpCard = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = cardBg(Color.parseColor("#0c1829"), Color.parseColor("#1f4d68"))
            setPadding(dp(12), dp(10), dp(12), dp(10))
        }
        vpCard.addView(TextView(this).apply {
            text = "🛡️ 离线声纹识别 & 纯净听写 (3D-Speaker CAM++ · 自动过滤视频与旁人声音)"
            setTextColor(Color.parseColor("#6ee7b7"))
            textSize = 14f
            setPadding(0, 0, 0, dp(6))
        })

        tvEnrollHint = TextView(this).apply {
            setTextColor(Color.parseColor("#fde68a"))
            textSize = 13.5f
            background = cardBg(Color.parseColor("#2a220c"), Color.parseColor("#855b12"))
            setPadding(dp(10), dp(8), dp(10), dp(8))
            visibility = View.GONE
        }
        vpCard.addView(tvEnrollHint, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
        ).apply { bottomMargin = dp(8) })

        profileListBox = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        vpCard.addView(profileListBox, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
        ).apply { bottomMargin = dp(8) })

        val enrollRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        etMemberName = EditText(this).apply {
            hint = "成员名（默认主人）"
            setTextColor(Color.WHITE)
            setHintTextColor(Color.parseColor("#64748b"))
            textSize = 13.5f
        }
        val btnEnrollOwner = makeBtn("👑 录入主人声纹", "#059669") {
            val nm = etMemberName.text.toString().trim().ifEmpty { "主人" }
            startEnroll(nm, "owner")
        }
        val btnEnrollMember = makeBtn("➕ 录入成员", "#0284c7") {
            val nm = etMemberName.text.toString().trim().ifEmpty { "家人" }
            startEnroll(nm, "member")
        }
        btnCancelEnroll = makeBtn("⏹ 取消", "#dc2626") {
            startService(Intent(this, VoiceWakeService::class.java).apply { action = VoiceWakeService.ACTION_ENROLL_CANCEL })
        }.apply { visibility = View.GONE }

        enrollRow.addView(etMemberName, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1.1f))
        enrollRow.addView(btnEnrollOwner, LinearLayout.LayoutParams(0, dp(38), 1f).apply { leftMargin = dp(6) })
        enrollRow.addView(btnEnrollMember, LinearLayout.LayoutParams(0, dp(38), 0.85f).apply { leftMargin = dp(6) })
        enrollRow.addView(btnCancelEnroll, LinearLayout.LayoutParams(0, dp(38), 0.7f).apply { leftMargin = dp(6) })
        vpCard.addView(enrollRow, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
        ).apply { bottomMargin = dp(8) })

        val polRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        btnPolTiered = makeBtn("🛡️ 分级权限（推荐）", "#1e293b") { selectPolicy("tiered") }
        btnPolStrict = makeBtn("🔒 严格仅认主人", "#1e293b") { selectPolicy("strict") }
        btnPolIdentify = makeBtn("👥 仅识别称呼", "#1e293b") { selectPolicy("identify") }
        listOf(btnPolTiered, btnPolStrict, btnPolIdentify).forEachIndexed { idx, b ->
            polRow.addView(b, LinearLayout.LayoutParams(0, dp(36), 1f).apply {
                if (idx > 0) leftMargin = dp(6)
            })
        }
        vpCard.addView(polRow, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
        ).apply { bottomMargin = dp(6) })

        val initVpThresh = sp.getFloat(VoiceWakeService.KEY_VP_THRESHOLD, VoiceWakeService.DEFAULT_VP_THRESHOLD)
        val vpThreshRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(0, dp(2), 0, dp(2))
        }
        tvVpThreshold = TextView(this).apply {
            text = "声纹相似度阈值：${"%.2f".format(initVpThresh)}（越高越严格，建议 0.48~0.62；即时生效）"
            setTextColor(Color.parseColor("#94a3b8"))
            textSize = 12f
        }
        btnPureListen = makeBtn("🎙️ 仅听已录入声纹：开", "#047857") {
            val cur = sp.getBoolean(VoiceWakeService.KEY_VP_PURE_LISTEN, true)
            sp.edit().putBoolean(VoiceWakeService.KEY_VP_PURE_LISTEN, !cur).apply()
            VoiceWakeService.addLog("🛡️ 听指令声纹纯净过滤已${if (!cur) "开启（仅保留已录入声纹）" else "关闭（允许所有人声输入）"}")
            refreshUi()
        }
        btnAutoLearn = makeBtn("🧬 越用越准：开", "#6d28d9") {
            val cur = sp.getBoolean(VoiceWakeService.KEY_VP_AUTO_LEARN, true)
            sp.edit().putBoolean(VoiceWakeService.KEY_VP_AUTO_LEARN, !cur).apply()
            VoiceWakeService.addLog("🧬 声纹高置信度防漂移自学习已${if (!cur) "开启（日常使用自动覆盖新场景）" else "关闭（仅使用手动录入原型）"}")
            refreshUi()
        }
        vpThreshRow.addView(tvVpThreshold, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        vpThreshRow.addView(btnPureListen, LinearLayout.LayoutParams(dp(150), dp(34)).apply { leftMargin = dp(6) })
        vpThreshRow.addView(btnAutoLearn, LinearLayout.LayoutParams(dp(116), dp(34)).apply { leftMargin = dp(6) })
        vpCard.addView(vpThreshRow)

        val seekVp = SeekBar(this).apply {
            max = 43
            progress = ((initVpThresh - 0.35f) * 100f).toInt().coerceIn(0, 43)
            setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
                override fun onProgressChanged(s: SeekBar?, p: Int, fromUser: Boolean) {
                    val v = 0.35f + p / 100f
                    tvVpThreshold.text = "声纹相似度阈值：${"%.2f".format(v)}（越高越严格，建议 0.48~0.62；即时生效）"
                    sp.edit().putFloat(VoiceWakeService.KEY_VP_THRESHOLD, v).apply()
                }
                override fun onStartTrackingTouch(s: SeekBar?) {}
                override fun onStopTrackingTouch(s: SeekBar?) {}
            })
        }
        vpCard.addView(seekVp)
        root.addView(vpCard, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
        ).apply { bottomMargin = dp(10) })

        // ==================== 中枢地址与访问口令卡片 ====================
        val cfgCard = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = cardBg(Color.parseColor("#0d1528"), Color.parseColor("#243656"))
            setPadding(dp(12), dp(8), dp(12), dp(8))
        }
        val urlRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        etCoreUrl = EditText(this).apply {
            setText(sp.getString(VoiceWakeService.KEY_CORE_URL, VoiceWakeService.DEFAULT_CORE_URL))
            setTextColor(Color.WHITE)
            setHintTextColor(Color.parseColor("#64748b"))
            hint = "http://127.0.0.1:8890"
            textSize = 13.5f
            setSingleLine(true)
        }
        val tokRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(0, dp(4), 0, 0)
        }
        etCoreToken = EditText(this).apply {
            setText(sp.getString(VoiceWakeService.KEY_CORE_TOKEN, ""))
            setTextColor(Color.WHITE)
            setHintTextColor(Color.parseColor("#64748b"))
            hint = "访问口令 DESK_CORE_TOKEN（可选，未设留空）"
            textSize = 13f
            setSingleLine(true)
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
        }
        val btnSave = makeBtn("保存中枢配置", "#0284c7") {
            val cleanUrl = etCoreUrl.text.toString().trim().ifEmpty { VoiceWakeService.DEFAULT_CORE_URL }
            val cleanTok = etCoreToken.text.toString().trim()
            etCoreUrl.setText(cleanUrl)
            sp.edit()
                .putString(VoiceWakeService.KEY_CORE_URL, cleanUrl)
                .putString(VoiceWakeService.KEY_CORE_TOKEN, cleanTok)
                .apply()
            val tokHint = if (cleanTok.isNotEmpty()) "（已启用口令鉴权）" else "（无口令）"
            VoiceWakeService.addLog("💾 已保存 Desk Core 地址：$cleanUrl $tokHint")
            if (VoiceWakeService.running) {
                startService(Intent(this, VoiceWakeService::class.java).apply {
                    action = VoiceWakeService.ACTION_RECONNECT_CORE
                })
            }
            refreshUi()
        }
        val btnClearTok = makeBtn("清口令", "#334155") {
            etCoreToken.setText("")
            sp.edit().putString(VoiceWakeService.KEY_CORE_TOKEN, "").apply()
            VoiceWakeService.addLog("🧹 已清空本地访问口令")
            if (VoiceWakeService.running) {
                startService(Intent(this, VoiceWakeService::class.java).apply {
                    action = VoiceWakeService.ACTION_RECONNECT_CORE
                })
            }
        }
        urlRow.addView(etCoreUrl, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        urlRow.addView(btnSave, LinearLayout.LayoutParams(dp(106), dp(36)).apply { leftMargin = dp(8) })
        tokRow.addView(etCoreToken, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        tokRow.addView(btnClearTok, LinearLayout.LayoutParams(dp(72), dp(34)).apply { leftMargin = dp(8) })
        cfgCard.addView(urlRow)
        cfgCard.addView(tokRow)
        root.addView(cfgCard, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
        ).apply { bottomMargin = dp(10) })

        // 实时日志窗口
        val logBox = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = cardBg(Color.parseColor("#090f1d"), Color.parseColor("#1e293b"))
            setPadding(dp(12), dp(10), dp(12), dp(10))
            minimumHeight = dp(150)
        }
        tvLogs = TextView(this).apply {
            setTextColor(Color.parseColor("#cbd5e1"))
            textSize = 12.5f
            setLineSpacing(dp(3).toFloat(), 1f)
        }
        logBox.addView(tvLogs)
        root.addView(logBox, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
        ))

        setContentView(pageScroll)
    }

    private fun syncSpinnersFromPrefs() {
        val sp = getSharedPreferences(VoiceWakeService.PREFS_NAME, MODE_PRIVATE)
        val provider = sp.getString(VoiceWakeService.KEY_TTS_PROVIDER, VoiceWakeService.DEFAULT_TTS_PROVIDER)
        val curVoice = if (provider == "offline") "offline"
            else (sp.getString(VoiceWakeService.KEY_TTS_VOICE, VoiceWakeService.DEFAULT_TTS_VOICE) ?: VoiceWakeService.DEFAULT_TTS_VOICE)
        val curRate = sp.getString(VoiceWakeService.KEY_TTS_RATE, VoiceWakeService.DEFAULT_TTS_RATE) ?: VoiceWakeService.DEFAULT_TTS_RATE
        val vIdx = VoiceWakeService.TTS_VOICE_OPTIONS.indexOfFirst { it.first == curVoice }.coerceAtLeast(0)
        val rIdx = VoiceWakeService.TTS_RATE_OPTIONS.indexOfFirst { it.first == curRate }.coerceAtLeast(2)
        suppressSpinnerSync = true
        if (spTtsVoice.selectedItemPosition != vIdx) spTtsVoice.setSelection(vIdx, false)
        if (spTtsRate.selectedItemPosition != rIdx) spTtsRate.setSelection(rIdx, false)
        spTtsVoice.post { suppressSpinnerSync = false }
    }

    private fun startEnroll(name: String, role: String) {
        val i = Intent(this, VoiceWakeService::class.java).apply {
            action = VoiceWakeService.ACTION_ENROLL_START
            putExtra(VoiceWakeService.EXTRA_SPEAKER_NAME, name)
            putExtra(VoiceWakeService.EXTRA_SPEAKER_ROLE, role)
        }
        startService(i)
        etMemberName.setText("")
    }

    private fun startReinforce(name: String) {
        val i = Intent(this, VoiceWakeService::class.java).apply {
            action = VoiceWakeService.ACTION_REINFORCE_START
            putExtra(VoiceWakeService.EXTRA_SPEAKER_NAME, name)
        }
        startService(i)
    }

    private fun selectPolicy(policy: String) {
        val sp = getSharedPreferences(VoiceWakeService.PREFS_NAME, MODE_PRIVATE)
        sp.edit().putString(VoiceWakeService.KEY_VP_POLICY, policy).apply()
        startService(Intent(this, VoiceWakeService::class.java).apply {
            action = VoiceWakeService.ACTION_SYNC_POLICY
            putExtra(VoiceWakeService.EXTRA_POLICY, policy)
        })
        refreshUi()
    }

    private fun makeBtn(label: String, colorHex: String, onClick: () -> Unit): Button {
        return Button(this).apply {
            text = label
            setTextColor(Color.WHITE)
            textSize = 12.5f
            isAllCaps = false
            setPadding(dp(8), 0, dp(8), 0)
            minHeight = 0
            minimumHeight = 0
            background = cardBg(Color.parseColor(colorHex), Color.parseColor("#44ffffff"))
            setOnClickListener { onClick() }
        }
    }

    private fun ensurePermissionsAndStart() {
        val perms = mutableListOf(Manifest.permission.RECORD_AUDIO)
        if (Build.VERSION.SDK_INT >= 33) perms.add(Manifest.permission.POST_NOTIFICATIONS)
        val missing = perms.filter { ContextCompat.checkSelfPermission(this, it) != PackageManager.PERMISSION_GRANTED }
        if (missing.isEmpty()) {
            startVoiceService()
        } else {
            permLauncher.launch(missing.toTypedArray())
        }
    }

    private fun startVoiceService() {
        val i = Intent(this, VoiceWakeService::class.java).apply {
            action = VoiceWakeService.ACTION_START
        }
        ContextCompat.startForegroundService(this, i)
        refreshUi()
    }

    private fun refreshProfiles() {
        profileListBox.removeAllViews()
        val list = VoiceprintStore.loadAll(this)
        if (list.isEmpty()) {
            profileListBox.addView(TextView(this).apply {
                text = "尚未录入声纹（录入后可自动只听已录入声纹、过滤外放视频/旁人干扰并保护主机安全）"
                setTextColor(Color.parseColor("#94a3b8"))
                textSize = 12.5f
            })
            return
        }
        for (p in list) {
            val row = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                background = cardBg(Color.parseColor("#11223a"), Color.parseColor("#2a4a6e"))
                setPadding(dp(10), dp(6), dp(8), dp(6))
            }
            val icon = if (p.role == "owner") "👑" else "👤"
            val roleTxt = if (p.role == "owner") "主人（全部权限）" else "成员"
            val protoDetail = if (p.learnedCount > 0) {
                "原型 ${p.totalPrototypes} 条（手动 ${p.manualCount} + 自学 ${p.learnedCount}）"
            } else {
                "原型 ${p.manualCount} 条（多场景可点强化追加）"
            }
            val tv = TextView(this).apply {
                text = "$icon ${p.name} · $roleTxt · $protoDetail"
                setTextColor(Color.parseColor("#e2e8f0"))
                textSize = 12.5f
            }
            val btnReinforce = makeBtn("💪 强化", "#0d9488") {
                startReinforce(p.name)
            }
            val btnDel = makeBtn("删除", "#7f1d1d") {
                VoiceprintStore.removeProfile(this, p.name)
                VoiceWakeService.addLog("🗑️ 已删除声纹档案：${p.name}")
                refreshUi()
            }
            row.addView(tv, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
            row.addView(btnReinforce, LinearLayout.LayoutParams(dp(74), dp(30)).apply { leftMargin = dp(6) })
            if (p.learnedCount > 0) {
                val btnResetLearn = makeBtn("清自学", "#475569") {
                    VoiceprintStore.resetAutoLearned(this, p.name)
                    VoiceWakeService.addLog("🧹 已重置「${p.name}」的自学习原型（保留全部手动锚点）")
                    refreshUi()
                }
                row.addView(btnResetLearn, LinearLayout.LayoutParams(dp(64), dp(30)).apply { leftMargin = dp(6) })
            }
            row.addView(btnDel, LinearLayout.LayoutParams(dp(56), dp(30)).apply { leftMargin = dp(6) })
            profileListBox.addView(row, LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { bottomMargin = dp(5) })
        }
    }

    private fun refreshPolicyButtons() {
        val sp = getSharedPreferences(VoiceWakeService.PREFS_NAME, MODE_PRIVATE)
        val cur = sp.getString(VoiceWakeService.KEY_VP_POLICY, VoiceWakeService.DEFAULT_VP_POLICY)
        val pairs = listOf(
            btnPolTiered to "tiered",
            btnPolStrict to "strict",
            btnPolIdentify to "identify"
        )
        for ((btn, key) in pairs) {
            val active = cur == key
            btn.background = cardBg(
                Color.parseColor(if (active) "#0284c7" else "#1e293b"),
                Color.parseColor(if (active) "#7dd3fc" else "#334155")
            )
        }
        val wakeScr = sp.getBoolean(VoiceWakeService.KEY_WAKE_SCREEN, true)
        btnWakeScreen.text = if (wakeScr) "💡 唤醒亮屏：开" else "🌙 唤醒亮屏：关"
        btnWakeScreen.background = cardBg(
            Color.parseColor(if (wakeScr) "#0369a1" else "#1e293b"),
            Color.parseColor(if (wakeScr) "#7dd3fc" else "#334155")
        )
        val pureOn = sp.getBoolean(VoiceWakeService.KEY_VP_PURE_LISTEN, true)
        btnPureListen.text = if (pureOn) "🎙️ 仅听已录入声纹：开" else "🎙️ 仅听已录入声纹：关"
        btnPureListen.background = cardBg(
            Color.parseColor(if (pureOn) "#047857" else "#1e293b"),
            Color.parseColor(if (pureOn) "#6ee7b7" else "#334155")
        )
        val autoLearnOn = sp.getBoolean(VoiceWakeService.KEY_VP_AUTO_LEARN, true)
        btnAutoLearn.text = if (autoLearnOn) "🧬 越用越准：开" else "🧬 越用越准：关"
        btnAutoLearn.background = cardBg(
            Color.parseColor(if (autoLearnOn) "#6d28d9" else "#1e293b"),
            Color.parseColor(if (autoLearnOn) "#c4b5fd" else "#334155")
        )
        val followOn = sp.getBoolean(VoiceWakeService.KEY_FOLLOW_UP, true)
        val followSec = sp.getInt(VoiceWakeService.KEY_FOLLOW_UP_SEC, 5)
        btnFollowUp.text = if (followOn) "💬 免唤醒追问：开 (${followSec}s)" else "💬 免唤醒追问：关"
        btnFollowUp.background = cardBg(
            Color.parseColor(if (followOn) "#1d4ed8" else "#1e293b"),
            Color.parseColor(if (followOn) "#93c5fd" else "#334155")
        )
        val duckOn = sp.getBoolean(VoiceWakeService.KEY_AUTO_DUCK, false)
        btnAutoDuck.text = if (duckOn) "🔇 唤醒暂避电脑媒体：开" else "🔇 唤醒暂避电脑媒体：关"
        btnAutoDuck.background = cardBg(
            Color.parseColor(if (duckOn) "#0f766e" else "#1e293b"),
            Color.parseColor(if (duckOn) "#5eead4" else "#334155")
        )
    }

    private fun refreshUi() {
        tvStatus.text = "当前状态：${VoiceWakeService.currentStateText}  |  唤醒词：${VoiceWakeService.activeWakeWordsDisplay}"
        btnToggle.text = if (VoiceWakeService.running) "停止监听" else "启动监听"
        btnCancelEnroll.visibility = if (VoiceWakeService.enrolling) View.VISIBLE else View.GONE
        val hint = VoiceWakeService.enrollHintText
        if (hint.isNotBlank()) {
            tvEnrollHint.text = hint
            tvEnrollHint.visibility = View.VISIBLE
        } else {
            tvEnrollHint.visibility = View.GONE
        }
        val learned = VoiceWakeService.loadLearnedRules(this)
        if (learned.isNotEmpty()) {
            tvLearnedHint.text = "✅ 已声学校准专属发音：${learned.keys.joinToString("、")}"
            tvLearnedHint.visibility = View.VISIBLE
        } else {
            tvLearnedHint.visibility = View.GONE
        }
        syncSpinnersFromPrefs()
        refreshProfiles()
        refreshPolicyButtons()
        tvLogs.text = if (VoiceWakeService.logs.isEmpty()) "等待语音事件..." else VoiceWakeService.logs.joinToString("\n")
    }
}
