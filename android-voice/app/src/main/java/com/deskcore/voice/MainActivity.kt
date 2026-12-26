package com.deskcore.voice

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.SeekBar
import android.widget.TextView
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat

/**
 * 小七语音伴侣控制台：管理 24h 低功耗离线唤醒、自定义中文唤醒词热更新、离线声纹录入与策略、Desk Core 地址与实时日志
 */
class MainActivity : AppCompatActivity() {

    private lateinit var tvStatus: TextView
    private lateinit var tvEnrollHint: TextView
    private lateinit var tvThreshold: TextView
    private lateinit var tvVpThreshold: TextView
    private lateinit var tvLogs: TextView
    private lateinit var etCoreUrl: EditText
    private lateinit var etWakeWords: EditText
    private lateinit var etMemberName: EditText
    private lateinit var btnToggle: Button
    private lateinit var btnWakeScreen: Button
    private lateinit var btnCancelEnroll: Button
    private lateinit var btnPolTiered: Button
    private lateinit var btnPolStrict: Button
    private lateinit var btnPolIdentify: Button
    private lateinit var profileListBox: LinearLayout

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
            text = "🎙️ 小七语音 · 离线唤醒 & 声纹识别控制台"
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
        val btnSpeak = makeBtn("🔊 测试语音", "#10b981") {
            startService(Intent(this, VoiceWakeService::class.java).apply { action = VoiceWakeService.ACTION_SPEAK_TEST })
        }
        val btnOpenCore = makeBtn("🖥️ 打开中枢", "#334155") {
            val url = etCoreUrl.text.toString().trim().ifEmpty { VoiceWakeService.DEFAULT_CORE_URL }
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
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

        // ==================== 自定义唤醒词卡片 ====================
        val kwCard = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = cardBg(Color.parseColor("#0d172c"), Color.parseColor("#2a4a78"))
            setPadding(dp(12), dp(10), dp(12), dp(10))
        }
        kwCard.addView(TextView(this).apply {
            text = "🎯 自定义离线唤醒词（支持中文与 Gemini/Jarvis/Claude 等英文名，保存后 1 秒热生效）"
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
            hint = "如：小七小七, 你好小七, 贾维斯（建议 3~4 字防误触）"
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
        val btnResetKw = makeBtn("默认", "#334155") {
            etWakeWords.setText(VoiceWakeService.DEFAULT_WAKE_WORDS)
            startService(Intent(this, VoiceWakeService::class.java).apply {
                action = VoiceWakeService.ACTION_UPDATE_KEYWORDS
                putExtra(VoiceWakeService.EXTRA_KEYWORDS, VoiceWakeService.DEFAULT_WAKE_WORDS)
            })
        }
        kwRow.addView(etWakeWords, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        kwRow.addView(btnSaveKw, LinearLayout.LayoutParams(dp(86), dp(36)).apply { leftMargin = dp(6) })
        kwRow.addView(btnResetKw, LinearLayout.LayoutParams(dp(58), dp(36)).apply { leftMargin = dp(6) })
        kwCard.addView(kwRow)

        val initThresh = sp.getFloat(VoiceWakeService.KEY_THRESHOLD, 0.25f)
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

        // ==================== 声纹识别与安全策略卡片 ====================
        val vpCard = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = cardBg(Color.parseColor("#0c1829"), Color.parseColor("#1f4d68"))
            setPadding(dp(12), dp(10), dp(12), dp(10))
        }
        vpCard.addView(TextView(this).apply {
            text = "🛡️ 离线声纹识别 (3D-Speaker CAM++ · 本地加密档案)"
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
        btnCancelEnroll = makeBtn("⏹ 取消录入", "#dc2626") {
            startService(Intent(this, VoiceWakeService::class.java).apply { action = VoiceWakeService.ACTION_ENROLL_CANCEL })
        }.apply { visibility = View.GONE }

        enrollRow.addView(etMemberName, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1.1f))
        enrollRow.addView(btnEnrollOwner, LinearLayout.LayoutParams(0, dp(38), 1f).apply { leftMargin = dp(6) })
        enrollRow.addView(btnEnrollMember, LinearLayout.LayoutParams(0, dp(38), 0.85f).apply { leftMargin = dp(6) })
        enrollRow.addView(btnCancelEnroll, LinearLayout.LayoutParams(0, dp(38), 0.85f).apply { leftMargin = dp(6) })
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
        tvVpThreshold = TextView(this).apply {
            text = "声纹相似度阈值：${"%.2f".format(initVpThresh)}（越高越严格，建议 0.48~0.62；即时生效）"
            setTextColor(Color.parseColor("#94a3b8"))
            textSize = 12f
        }
        vpCard.addView(tvVpThreshold)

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

        // ==================== 中枢地址卡片 ====================
        val cfgCard = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            background = cardBg(Color.parseColor("#0d1528"), Color.parseColor("#243656"))
            setPadding(dp(12), dp(8), dp(12), dp(8))
        }
        etCoreUrl = EditText(this).apply {
            setText(sp.getString(VoiceWakeService.KEY_CORE_URL, VoiceWakeService.DEFAULT_CORE_URL))
            setTextColor(Color.WHITE)
            setHintTextColor(Color.parseColor("#64748b"))
            hint = "http://127.0.0.1:8890"
            textSize = 13.5f
        }
        val btnSave = makeBtn("保存中枢地址", "#0284c7") {
            sp.edit().putString(VoiceWakeService.KEY_CORE_URL, etCoreUrl.text.toString().trim()).apply()
            VoiceWakeService.addLog("💾 已保存 Desk Core 地址：${etCoreUrl.text}")
            refreshUi()
        }
        cfgCard.addView(etCoreUrl, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        cfgCard.addView(btnSave, LinearLayout.LayoutParams(dp(106), dp(36)).apply { leftMargin = dp(8) })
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

    private fun startEnroll(name: String, role: String) {
        val i = Intent(this, VoiceWakeService::class.java).apply {
            action = VoiceWakeService.ACTION_ENROLL_START
            putExtra(VoiceWakeService.EXTRA_SPEAKER_NAME, name)
            putExtra(VoiceWakeService.EXTRA_SPEAKER_ROLE, role)
        }
        startService(i)
        etMemberName.setText("")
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
                text = "尚未录入声纹（录入后可自动识别主人/家人，保护主机远程开关机与锁屏安全）"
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
            val tv = TextView(this).apply {
                text = "$icon ${p.name} · $roleTxt · 已采集 ${p.samplesCount} 句声纹"
                setTextColor(Color.parseColor("#e2e8f0"))
                textSize = 13f
            }
            val btnDel = makeBtn("删除", "#7f1d1d") {
                VoiceprintStore.removeProfile(this, p.name)
                VoiceWakeService.addLog("🗑️ 已删除声纹档案：${p.name}")
                refreshUi()
            }
            row.addView(tv, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
            row.addView(btnDel, LinearLayout.LayoutParams(dp(64), dp(30)))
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
        refreshProfiles()
        refreshPolicyButtons()
        tvLogs.text = if (VoiceWakeService.logs.isEmpty()) "等待语音事件..." else VoiceWakeService.logs.joinToString("\n")
    }
}
