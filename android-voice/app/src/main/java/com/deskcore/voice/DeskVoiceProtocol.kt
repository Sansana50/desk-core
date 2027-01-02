package com.deskcore.voice

import kotlin.math.sqrt

/**
 * 纯 Kotlin 协议与算法核心（零 Android Framework 依赖，可在 JVM 上直接跑 JUnit 单元测试）：
 *   1. SSE ui-cmd 唤醒判定（兼容 wake 与 wake-standby）
 *   2. ask-settled 精准匹配判定（绝不误杀队列下一题）
 *   3. 与服务端 src/ai/actions.js 保持一致的 TTS 分句切分
 *   4. 声纹向量余弦相似度计算
 */
object DeskVoiceProtocol {

    fun isWakeUiCommand(cmd: String?): Boolean {
        val norm = cmd?.trim()?.lowercase() ?: return false
        return norm == "wake" || norm == "wake-standby"
    }

    fun shouldInterruptActiveAsk(activeAskId: String?, settledAskId: String?): Boolean {
        val a = activeAskId?.trim().orEmpty()
        val s = settledAskId?.trim().orEmpty()
        return a.isNotEmpty() && a == s
    }

    fun cosineSimilarity(a: FloatArray, b: FloatArray): Float {
        if (a.isEmpty() || a.size != b.size) return 0f
        var dot = 0.0
        var normA = 0.0
        var normB = 0.0
        for (i in a.indices) {
            val x = a[i].toDouble()
            val y = b[i].toDouble()
            dot += x * y
            normA += x * x
            normB += y * y
        }
        val denom = sqrt(normA) * sqrt(normB)
        return if (denom <= 1e-12) 0f else (dot / denom).toFloat()
    }

    fun splitSentencesForTts(raw: String): List<String> {
        val cleaned = raw.replace(Regex("\\s+"), " ").trim()
        if (cleaned.isEmpty()) return emptyList()
        if (cleaned.length <= 28) return listOf(cleaned)

        val parts = mutableListOf<String>()
        val buf = StringBuilder()
        for (ch in cleaned) {
            buf.append(ch)
            val isHardBreak = ch in charArrayOf('。', '！', '？', '!', '?', '；', ';', '\n')
            val isSoftBreak = ch in charArrayOf('，', ',') && buf.length >= 22
            if ((isHardBreak && buf.length >= 6) || isSoftBreak || buf.length >= 48) {
                val seg = buf.toString().trim()
                if (seg.isNotEmpty()) parts.add(seg)
                buf.setLength(0)
            }
        }
        val tail = buf.toString().trim()
        if (tail.isNotEmpty()) {
            if (parts.isNotEmpty() && tail.length <= 6) {
                parts[parts.lastIndex] = parts.last() + tail
            } else {
                parts.add(tail)
            }
        }
        return if (parts.isEmpty()) listOf(cleaned) else parts
    }
}
