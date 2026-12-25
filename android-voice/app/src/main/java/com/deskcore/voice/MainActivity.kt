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
 * 小七语音伴侣控制台：管理 24h 离线唤醒开关、Desk Core 地址、唤醒灵敏度与实时日志
 */
class MainActivity : AppCompatActivity() {

    private lateinit var tvStatus: TextView
    private lateinit var tvThreshold: TextView
    private lateinit var tvLogs: TextView
    private lateinit var etCoreUrl: EditText
    private lateinit var btnToggle: Button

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
        cornerRadius = dp(14).toFloat()
        setStroke(dp(1), stroke)
    }

    private fun buildLayout() {
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.parseColor("#070c17"))
            setPadding(dp(20), dp(18), dp(20), dp(18))
        }

        val title = TextView(this).apply {
            text = "🎙️ 小七语音 · Desk Core 离线唤醒引擎"
            setTextColor(Color.parseColor("#f0f9ff"))
            textSize = 20f
            setPadding(0, 0, 0, dp(6))
        }
        root.addView(title)

        tvStatus = TextView(this).apply {
            text = "初始化中..."
            setTextColor(Color.parseColor("#7dd3fc"))
            textSize = 15f
            background = cardBg(Color.parseColor("#111b33"), Color.parseColor("#334e7c"))
            setPadding(dp(14), dp(12), dp(14), dp(12))
        }
        root.addView(tvStatus, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
        ).apply { bottomMargin = dp(12) })

        // 按钮行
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
        val btnSpeak = makeBtn("🔊 测试语音", "#10b981") {
            startService(Intent(this, VoiceWakeService::class.java).apply { action = VoiceWakeService.ACTION_SPEAK_TEST })
        }
        val btnOpenCore = makeBtn("🖥️ 打开中枢", "#334155") {
            val url = etCoreUrl.text.toString().trim().ifEmpty { VoiceWakeService.DEFAULT_CORE_URL }
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
        }
        listOf(btnToggle, btnManual, btnSpeak, btnOpenCore).forEachIndexed { idx, b ->
            btnRow.addView(b, LinearLayout.LayoutParams(0, dp(42), 1f).apply {
                if (idx > 0) leftMargin = dp(8)
            })
        }
        root.addView(btnRow, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
        ).apply { bottomMargin = dp(12) })

        // 设置卡片
        val sp = getSharedPreferences(VoiceWakeService.PREFS_NAME, MODE_PRIVATE)
        val cfgCard = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = cardBg(Color.parseColor("#0d1528"), Color.parseColor("#243656"))
            setPadding(dp(14), dp(12), dp(14), dp(12))
        }
        val urlRow = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
        etCoreUrl = EditText(this).apply {
            setText(sp.getString(VoiceWakeService.KEY_CORE_URL, VoiceWakeService.DEFAULT_CORE_URL))
            setTextColor(Color.WHITE)
            setHintTextColor(Color.parseColor("#64748b"))
            hint = "http://127.0.0.1:8890"
            textSize = 14f
        }
        val btnSave = makeBtn("保存地址", "#0284c7") {
            sp.edit().putString(VoiceWakeService.KEY_CORE_URL, etCoreUrl.text.toString().trim()).apply()
            VoiceWakeService.addLog("💾 已保存 Desk Core 地址：${etCoreUrl.text}")
            refreshUi()
        }
        urlRow.addView(etCoreUrl, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        urlRow.addView(btnSave, LinearLayout.LayoutParams(dp(96), dp(38)).apply { leftMargin = dp(8) })
        cfgCard.addView(urlRow)

        val initThresh = sp.getFloat(VoiceWakeService.KEY_THRESHOLD, 0.25f)
        tvThreshold = TextView(this).apply {
            text = "唤醒词阈值：${"%.2f".format(initThresh)}（越小越灵敏，建议 0.20~0.35；改后重启监听生效）"
            setTextColor(Color.parseColor("#94a3b8"))
            textSize = 12.5f
            setPadding(0, dp(8), 0, dp(4))
        }
        cfgCard.addView(tvThreshold)

        val seek = SeekBar(this).apply {
            max = 50
            progress = ((initThresh - 0.10f) * 100f).toInt().coerceIn(0, 50)
            setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
                override fun onProgressChanged(s: SeekBar?, p: Int, fromUser: Boolean) {
                    val v = 0.10f + p / 100f
                    tvThreshold.text = "唤醒词阈值：${"%.2f".format(v)}（越小越灵敏，建议 0.20~0.35；改后重启监听生效）"
                    sp.edit().putFloat(VoiceWakeService.KEY_THRESHOLD, v).apply()
                }
                override fun onStartTrackingTouch(s: SeekBar?) {}
                override fun onStopTrackingTouch(s: SeekBar?) {}
            })
        }
        cfgCard.addView(seek)
        root.addView(cfgCard, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
        ).apply { bottomMargin = dp(12) })

        // 实时日志窗口
        val logScroll = ScrollView(this).apply {
            background = cardBg(Color.parseColor("#090f1d"), Color.parseColor("#1e293b"))
            setPadding(dp(12), dp(10), dp(12), dp(10))
        }
        tvLogs = TextView(this).apply {
            setTextColor(Color.parseColor("#cbd5e1"))
            textSize = 13f
            setLineSpacing(dp(3).toFloat(), 1f)
        }
        logScroll.addView(tvLogs)
        root.addView(logScroll, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f
        ))

        setContentView(root)
    }

    private fun makeBtn(label: String, colorHex: String, onClick: () -> Unit): Button {
        return Button(this).apply {
            text = label
            setTextColor(Color.WHITE)
            textSize = 13f
            isAllCaps = false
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

    private fun refreshUi() {
        tvStatus.text = "当前状态：${VoiceWakeService.currentStateText}  |  唤醒词：小七小七 / 你好小七"
        btnToggle.text = if (VoiceWakeService.running) "停止监听" else "启动监听"
        tvLogs.text = if (VoiceWakeService.logs.isEmpty()) "等待语音事件..." else VoiceWakeService.logs.joinToString("\n")
    }
}
