package com.deskcore.voice

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.core.content.ContextCompat

/**
 * 平板开机自动拉起 24h 离线语音唤醒服务（与 Termux:Boot 的 Desk Core 同步常驻）
 */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == Intent.ACTION_BOOT_COMPLETED) {
            val svc = Intent(context, VoiceWakeService::class.java).apply {
                action = VoiceWakeService.ACTION_START
            }
            ContextCompat.startForegroundService(context, svc)
        }
    }
}
