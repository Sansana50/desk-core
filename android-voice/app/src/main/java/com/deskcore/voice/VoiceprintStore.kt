package com.deskcore.voice

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import kotlin.math.sqrt

/**
 * 离线声纹档案持久化管理（仅保存在平板本地 App 私有目录，绝不上传云端）
 */
object VoiceprintStore {

    private const val FILE_NAME = "voiceprints.json"

    data class VoiceProfile(
        val name: String,
        val role: String, // "owner" | "member"
        val embedding: FloatArray,
        val samplesCount: Int,
        val createdAt: Long
    )

    data class MatchResult(
        val name: String,
        val role: String, // "owner" | "member" | "guest" | "none"
        val score: Float,
        val verified: Boolean,
        val enrolledCount: Int
    ) {
        val isOwner: Boolean get() = verified && role == "owner"

        fun toJson(): JSONObject = JSONObject().apply {
            put("name", name)
            put("role", role)
            put("score", score.toDouble())
            put("verified", verified)
            put("enrolledCount", enrolledCount)
        }
    }

    @Synchronized
    fun loadAll(context: Context): MutableList<VoiceProfile> {
        val file = File(context.filesDir, FILE_NAME)
        if (!file.exists()) return mutableListOf()
        return try {
            val arr = JSONArray(file.readText(Charsets.UTF_8))
            val list = mutableListOf<VoiceProfile>()
            for (i in 0 until arr.length()) {
                val obj = arr.optJSONObject(i) ?: continue
                val name = obj.optString("name", "").trim()
                val role = if (obj.optString("role") == "owner") "owner" else "member"
                val embArr = obj.optJSONArray("embedding") ?: continue
                if (name.isEmpty() || embArr.length() < 32) continue
                val vec = FloatArray(embArr.length()) { idx -> embArr.optDouble(idx, 0.0).toFloat() }
                list.add(
                    VoiceProfile(
                        name = name,
                        role = role,
                        embedding = l2Normalize(vec),
                        samplesCount = obj.optInt("samplesCount", 3),
                        createdAt = obj.optLong("createdAt", System.currentTimeMillis())
                    )
                )
            }
            list
        } catch (_: Exception) {
            mutableListOf()
        }
    }

    @Synchronized
    fun saveAll(context: Context, list: List<VoiceProfile>) {
        val arr = JSONArray()
        for (p in list) {
            val embArr = JSONArray()
            for (v in p.embedding) embArr.put(v.toDouble())
            val obj = JSONObject().apply {
                put("name", p.name)
                put("role", p.role)
                put("embedding", embArr)
                put("samplesCount", p.samplesCount)
                put("createdAt", p.createdAt)
            }
            arr.put(obj)
        }
        val file = File(context.filesDir, FILE_NAME)
        file.writeText(arr.toString(), Charsets.UTF_8)
    }

    @Synchronized
    fun upsertProfile(context: Context, name: String, role: String, embeddings: List<FloatArray>): VoiceProfile? {
        if (embeddings.isEmpty()) return null
        val dim = embeddings[0].size
        if (dim < 32) return null
        val avg = FloatArray(dim)
        var validCount = 0
        for (e in embeddings) {
            if (e.size != dim) continue
            val norm = l2Normalize(e)
            for (i in 0 until dim) avg[i] += norm[i]
            validCount++
        }
        if (validCount == 0) return null
        val merged = l2Normalize(avg)
        val cleanName = name.trim().ifEmpty { if (role == "owner") "主人" else "成员" }.take(20)
        val cleanRole = if (role == "owner") "owner" else "member"
        val profile = VoiceProfile(
            name = cleanName,
            role = cleanRole,
            embedding = merged,
            samplesCount = validCount,
            createdAt = System.currentTimeMillis()
        )
        val list = loadAll(context)
        list.removeAll { it.name == cleanName || (cleanRole == "owner" && it.role == "owner" && cleanName == "主人") }
        if (cleanRole == "owner") list.add(0, profile) else list.add(profile)
        saveAll(context, list)
        return profile
    }

    @Synchronized
    fun removeProfile(context: Context, name: String): Boolean {
        val list = loadAll(context)
        val removed = list.removeAll { it.name == name }
        if (removed) saveAll(context, list)
        return removed
    }

    @Synchronized
    fun match(context: Context, candidate: FloatArray?, threshold: Float): MatchResult {
        val list = loadAll(context)
        return matchAgainst(list, candidate, threshold)
    }

    /**
     * 无磁盘 I/O 内存级声纹比对（供滑动窗口实时声纹提纯高频调用）
     */
    fun matchAgainst(
        profiles: List<VoiceProfile>,
        candidate: FloatArray?,
        threshold: Float,
        ownerOnly: Boolean = false
    ): MatchResult {
        if (profiles.isEmpty()) {
            return MatchResult(name = "", role = "none", score = 0f, verified = false, enrolledCount = 0)
        }
        val pool = if (ownerOnly) profiles.filter { it.role == "owner" }.ifEmpty { profiles } else profiles
        if (candidate == null || candidate.isEmpty()) {
            return MatchResult(name = "访客", role = "guest", score = 0f, verified = false, enrolledCount = profiles.size)
        }
        val norm = l2Normalize(candidate)
        var bestProfile: VoiceProfile? = null
        var bestScore = -1f
        for (p in pool) {
            if (p.embedding.size != norm.size) continue
            val s = cosineSimilarity(norm, p.embedding)
            if (s > bestScore) {
                bestScore = s
                bestProfile = p
            }
        }
        val clamped = bestScore.coerceIn(0f, 1f)
        return if (bestProfile != null && bestScore >= threshold) {
            MatchResult(
                name = bestProfile.name,
                role = bestProfile.role,
                score = clamped,
                verified = true,
                enrolledCount = profiles.size
            )
        } else {
            MatchResult(
                name = "访客",
                role = "guest",
                score = clamped,
                verified = false,
                enrolledCount = profiles.size
            )
        }
    }

    fun l2Normalize(vec: FloatArray): FloatArray {
        var sumSq = 0.0
        for (v in vec) sumSq += v.toDouble() * v.toDouble()
        val norm = sqrt(sumSq).toFloat()
        if (norm <= 1e-8f) return vec.copyOf()
        return FloatArray(vec.size) { i -> vec[i] / norm }
    }

    fun cosineSimilarity(a: FloatArray, b: FloatArray): Float {
        if (a.size != b.size || a.isEmpty()) return 0f
        var dot = 0.0
        for (i in a.indices) dot += a[i].toDouble() * b[i].toDouble()
        return dot.toFloat()
    }
}
