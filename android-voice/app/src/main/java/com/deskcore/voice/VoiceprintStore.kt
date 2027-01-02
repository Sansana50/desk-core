package com.deskcore.voice

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import kotlin.math.sqrt

/**
 * 离线多原型声纹档案持久化管理（仅保存在平板本地 App 私有目录，绝不上传云端）
 *
 * 核心能力：
 *  1) 向后兼容旧版单向量 voiceprints.json，无损自动升级为多原型结构
 *  2) 多原型融合匹配：同时保存原始手动锚点中心 + 最多 12 条手动/强化原型 + 最多 8 条自进化原型，
 *     解决远近距离、轻声/正常声、早晚音色变化导致的掉分问题
 *  3) 防漂移高置信度自进化学习：严格校验与原始手动锚点的相似度 (>=0.70)、新颖度 (<0.90) 与每日限额 (<=3/天)，
 *     原始手动锚点永不被自动样本污染，且支持随时一键重置自学习部分
 */
object VoiceprintStore {

    private const val FILE_NAME = "voiceprints.json"
    private const val MAX_MANUAL_TEMPLATES = 12
    private const val MAX_LEARNED_TEMPLATES = 8
    private const val MAX_AUTO_LEARN_PER_DAY = 3

    data class VoiceProfile(
        val name: String,
        val role: String, // "owner" | "member"
        val embedding: FloatArray, // 综合中心向量（兼容旧字段）
        val anchorCentroid: FloatArray, // 仅由手动录入/强化样本构成的防漂移锚点中心
        val manualTemplates: List<FloatArray>,
        val learnedTemplates: List<FloatArray>,
        val samplesCount: Int,
        val lastAutoLearnDay: String = "",
        val autoLearnedToday: Int = 0,
        val createdAt: Long,
        val updatedAt: Long = createdAt
    ) {
        val manualCount: Int get() = manualTemplates.size
        val learnedCount: Int get() = learnedTemplates.size
        val totalPrototypes: Int get() = manualTemplates.size + learnedTemplates.size
    }

    data class MatchResult(
        val name: String,
        val role: String, // "owner" | "member" | "guest" | "none"
        val score: Float,
        val verified: Boolean,
        val enrolledCount: Int
    ) {
        val isOwner: Boolean get() = verified && role == "owner"

        fun toPayloadMap(): Map<String, Any> = linkedMapOf(
            "name" to name,
            "role" to role,
            "score" to score.toDouble(),
            "verified" to verified,
            "isOwner" to isOwner,
            "enrolledCount" to enrolledCount
        )

        fun toJson(): JSONObject = JSONObject().apply {
            for ((k, v) in toPayloadMap()) {
                put(k, v)
            }
        }
    }

    data class AutoLearnResult(
        val learned: Boolean,
        val reason: String,
        val anchorSim: Float = 0f,
        val maxExistingSim: Float = 0f,
        val manualCount: Int = 0,
        val learnedCount: Int = 0
    )

    private fun todayKey(): String = SimpleDateFormat("yyyy-MM-dd", Locale.US).format(Date())

    private fun jsonToFloatArray(arr: JSONArray?): FloatArray? {
        if (arr == null || arr.length() < 32) return null
        val vec = FloatArray(arr.length()) { idx -> arr.optDouble(idx, 0.0).toFloat() }
        return l2Normalize(vec)
    }

    private fun floatArrayToJson(vec: FloatArray): JSONArray {
        val arr = JSONArray()
        for (v in vec) arr.put(v.toDouble())
        return arr
    }

    private fun parseTemplateList(arr: JSONArray?, expectedDim: Int): MutableList<FloatArray> {
        val out = mutableListOf<FloatArray>()
        if (arr == null) return out
        for (i in 0 until arr.length()) {
            val v = jsonToFloatArray(arr.optJSONArray(i)) ?: continue
            if (v.size == expectedDim) out.add(v)
        }
        return out
    }

    private fun computeWeightedCentroid(manual: List<FloatArray>, learned: List<FloatArray>, fallback: FloatArray): FloatArray {
        val dim = fallback.size
        val sum = FloatArray(dim)
        var totalW = 0f
        for (v in manual) {
            if (v.size != dim) continue
            for (i in 0 until dim) sum[i] += v[i] * 1.0f
            totalW += 1.0f
        }
        // 自进化样本采用较低权重 (0.45)，避免稀释手动锚点中心
        for (v in learned) {
            if (v.size != dim) continue
            for (i in 0 until dim) sum[i] += v[i] * 0.45f
            totalW += 0.45f
        }
        return if (totalW > 0f) l2Normalize(sum) else l2Normalize(fallback)
    }

    private fun computeMeanCentroid(vectors: List<FloatArray>, fallback: FloatArray): FloatArray {
        val dim = fallback.size
        val sum = FloatArray(dim)
        var cnt = 0
        for (v in vectors) {
            if (v.size != dim) continue
            for (i in 0 until dim) sum[i] += v[i]
            cnt++
        }
        return if (cnt > 0) l2Normalize(sum) else l2Normalize(fallback)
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
                val baseEmb = jsonToFloatArray(obj.optJSONArray("embedding")) ?: continue
                if (name.isEmpty()) continue
                val dim = baseEmb.size

                val manualList = parseTemplateList(obj.optJSONArray("manualTemplates"), dim)
                if (manualList.isEmpty()) {
                    // 无损兼容旧版单向量档案
                    manualList.add(baseEmb)
                }
                val learnedList = parseTemplateList(obj.optJSONArray("learnedTemplates"), dim)
                val anchor = jsonToFloatArray(obj.optJSONArray("anchorCentroid"))
                    ?: computeMeanCentroid(manualList, baseEmb)
                val mergedEmb = computeWeightedCentroid(manualList, learnedList, baseEmb)
                val created = obj.optLong("createdAt", System.currentTimeMillis())

                list.add(
                    VoiceProfile(
                        name = name,
                        role = role,
                        embedding = mergedEmb,
                        anchorCentroid = anchor,
                        manualTemplates = manualList,
                        learnedTemplates = learnedList,
                        samplesCount = maxOf(obj.optInt("samplesCount", manualList.size), manualList.size + learnedList.size),
                        lastAutoLearnDay = obj.optString("lastAutoLearnDay", ""),
                        autoLearnedToday = obj.optInt("autoLearnedToday", 0),
                        createdAt = created,
                        updatedAt = obj.optLong("updatedAt", created)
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
            val manualArr = JSONArray()
            for (m in p.manualTemplates) manualArr.put(floatArrayToJson(m))
            val learnedArr = JSONArray()
            for (l in p.learnedTemplates) learnedArr.put(floatArrayToJson(l))

            val obj = JSONObject().apply {
                put("name", p.name)
                put("role", p.role)
                put("embedding", floatArrayToJson(p.embedding))
                put("anchorCentroid", floatArrayToJson(p.anchorCentroid))
                put("manualTemplates", manualArr)
                put("learnedTemplates", learnedArr)
                put("samplesCount", p.samplesCount)
                put("lastAutoLearnDay", p.lastAutoLearnDay)
                put("autoLearnedToday", p.autoLearnedToday)
                put("createdAt", p.createdAt)
                put("updatedAt", p.updatedAt)
            }
            arr.put(obj)
        }
        val file = File(context.filesDir, FILE_NAME)
        file.writeText(arr.toString(), Charsets.UTF_8)
    }

    @Synchronized
    fun findByName(context: Context, name: String): VoiceProfile? {
        return loadAll(context).firstOrNull { it.name == name }
    }

    @Synchronized
    fun upsertProfile(context: Context, name: String, role: String, embeddings: List<FloatArray>): VoiceProfile? {
        if (embeddings.isEmpty()) return null
        val dim = embeddings[0].size
        if (dim < 32) return null
        val normalized = embeddings.filter { it.size == dim }.map { l2Normalize(it) }
        if (normalized.isEmpty()) return null

        val anchor = computeMeanCentroid(normalized, normalized[0])
        val cleanName = name.trim().ifEmpty { if (role == "owner") "主人" else "成员" }.take(20)
        val cleanRole = if (role == "owner") "owner" else "member"
        val now = System.currentTimeMillis()
        val profile = VoiceProfile(
            name = cleanName,
            role = cleanRole,
            embedding = anchor,
            anchorCentroid = anchor,
            manualTemplates = normalized.take(MAX_MANUAL_TEMPLATES),
            learnedTemplates = emptyList(),
            samplesCount = normalized.size,
            lastAutoLearnDay = "",
            autoLearnedToday = 0,
            createdAt = now,
            updatedAt = now
        )
        val list = loadAll(context)
        list.removeAll { it.name == cleanName || (cleanRole == "owner" && it.role == "owner" && cleanName == "主人") }
        if (cleanRole == "owner") list.add(0, profile) else list.add(profile)
        saveAll(context, list)
        return profile
    }

    /**
     * 强化追加训练：保留原有核心声纹原型，安全追加新场景（不同距离/轻声/语速）样本并重算综合中心
     */
    @Synchronized
    fun reinforceProfile(context: Context, name: String, newEmbeddings: List<FloatArray>): VoiceProfile? {
        if (newEmbeddings.isEmpty()) return null
        val list = loadAll(context)
        val idx = list.indexOfFirst { it.name == name }
        if (idx < 0) return null
        val old = list[idx]
        val dim = old.embedding.size
        val validNew = newEmbeddings.filter { it.size == dim }.map { l2Normalize(it) }
        if (validNew.isEmpty()) return null

        val mergedManual = old.manualTemplates.toMutableList()
        for (v in validNew) {
            if (mergedManual.size < MAX_MANUAL_TEMPLATES) {
                mergedManual.add(v)
            } else {
                // 永远保留最前 3 条最初核心锚点，仅淘汰超出配额后最冗余的一条追加原型
                var dropIdx = 3
                var highestRedundancy = -1f
                for (i in 3 until mergedManual.size) {
                    var maxSim = 0f
                    for (j in mergedManual.indices) {
                        if (i == j) continue
                        val s = cosineSimilarity(mergedManual[i], mergedManual[j])
                        if (s > maxSim) maxSim = s
                    }
                    if (maxSim > highestRedundancy) {
                        highestRedundancy = maxSim
                        dropIdx = i
                    }
                }
                mergedManual[dropIdx] = v
            }
        }

        val nextAnchor = computeMeanCentroid(mergedManual, old.anchorCentroid)
        val nextEmb = computeWeightedCentroid(mergedManual, old.learnedTemplates, nextAnchor)
        val updated = old.copy(
            embedding = nextEmb,
            anchorCentroid = nextAnchor,
            manualTemplates = mergedManual,
            samplesCount = mergedManual.size + old.learnedTemplates.size,
            updatedAt = System.currentTimeMillis()
        )
        list[idx] = updated
        saveAll(context, list)
        return updated
    }

    /**
     * 高置信度防漂移在线自进化学习：
     *   - 必须与最初手动锚点中心相似度 >= 0.70（彻底杜绝外放/旁人投毒或长期漂移）
     *   - 必须与当前已有原型最大相似度 < 0.90（仅吸收涵盖新距离/新语态/新时段的有价值样本）
     *   - 每日最多自动吸收 3 条，总容量上限 8 条（满后替换最冗余的旧自学习原型，永不触碰手动锚点）
     */
    @Synchronized
    fun tryAutoLearnSample(context: Context, profileName: String, candidate: FloatArray?): AutoLearnResult {
        if (candidate == null || candidate.size < 32) {
            return AutoLearnResult(false, "empty")
        }
        val list = loadAll(context)
        val idx = list.indexOfFirst { it.name == profileName }
        if (idx < 0) return AutoLearnResult(false, "not-found")
        val p = list[idx]
        if (candidate.size != p.embedding.size) return AutoLearnResult(false, "dim-mismatch")

        val today = todayKey()
        val usedToday = if (p.lastAutoLearnDay == today) p.autoLearnedToday else 0
        if (usedToday >= MAX_AUTO_LEARN_PER_DAY) {
            return AutoLearnResult(false, "daily-cap", manualCount = p.manualCount, learnedCount = p.learnedCount)
        }

        val norm = l2Normalize(candidate)
        val anchorSim = cosineSimilarity(norm, p.anchorCentroid)
        if (anchorSim < 0.70f) {
            return AutoLearnResult(false, "below-anchor", anchorSim = anchorSim, manualCount = p.manualCount, learnedCount = p.learnedCount)
        }

        val allExisting = p.manualTemplates + p.learnedTemplates
        var maxExistingSim = 0f
        for (t in allExisting) {
            val s = cosineSimilarity(norm, t)
            if (s > maxExistingSim) maxExistingSim = s
        }
        if (maxExistingSim >= 0.90f) {
            return AutoLearnResult(
                false, "already-covered",
                anchorSim = anchorSim, maxExistingSim = maxExistingSim,
                manualCount = p.manualCount, learnedCount = p.learnedCount
            )
        }
        if (maxExistingSim < 0.68f) {
            return AutoLearnResult(
                false, "low-confidence",
                anchorSim = anchorSim, maxExistingSim = maxExistingSim,
                manualCount = p.manualCount, learnedCount = p.learnedCount
            )
        }

        val nextLearned = p.learnedTemplates.toMutableList()
        if (nextLearned.size < MAX_LEARNED_TEMPLATES) {
            nextLearned.add(norm)
        } else {
            // 替换最冗余的一条自学习原型，持续提升覆盖多样性
            var dropIdx = 0
            var highestRedundancy = -1f
            for (i in nextLearned.indices) {
                var maxPeer = 0f
                for (t in p.manualTemplates) {
                    val s = cosineSimilarity(nextLearned[i], t)
                    if (s > maxPeer) maxPeer = s
                }
                for (j in nextLearned.indices) {
                    if (i == j) continue
                    val s = cosineSimilarity(nextLearned[i], nextLearned[j])
                    if (s > maxPeer) maxPeer = s
                }
                if (maxPeer > highestRedundancy) {
                    highestRedundancy = maxPeer
                    dropIdx = i
                }
            }
            nextLearned[dropIdx] = norm
        }

        val nextEmb = computeWeightedCentroid(p.manualTemplates, nextLearned, p.anchorCentroid)
        val updated = p.copy(
            embedding = nextEmb,
            learnedTemplates = nextLearned,
            samplesCount = p.manualTemplates.size + nextLearned.size,
            lastAutoLearnDay = today,
            autoLearnedToday = usedToday + 1,
            updatedAt = System.currentTimeMillis()
        )
        list[idx] = updated
        saveAll(context, list)
        return AutoLearnResult(
            learned = true,
            reason = "ok",
            anchorSim = anchorSim,
            maxExistingSim = maxExistingSim,
            manualCount = updated.manualCount,
            learnedCount = updated.learnedCount
        )
    }

    /**
     * 一键清空某成员的自进化学习样本，完整保留手动录入与强化训练的锚点原型
     */
    @Synchronized
    fun resetAutoLearned(context: Context, name: String): Boolean {
        val list = loadAll(context)
        val idx = list.indexOfFirst { it.name == name }
        if (idx < 0) return false
        val p = list[idx]
        val nextEmb = computeMeanCentroid(p.manualTemplates, p.anchorCentroid)
        list[idx] = p.copy(
            embedding = nextEmb,
            anchorCentroid = nextEmb,
            learnedTemplates = emptyList(),
            samplesCount = p.manualTemplates.size,
            autoLearnedToday = 0,
            updatedAt = System.currentTimeMillis()
        )
        saveAll(context, list)
        return true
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
     * 多原型融合打分（纯内存计算，骁龙 660 单次 <0.05ms）
     *   - 单原型（旧档）直接取余弦相似度
     *   - 多原型取：0.50 × 最佳场景原型 + 0.25 × Top-2 均值 + 0.25 × 综合中心
     *   兼顾多距离/多语态召回率与抗陌生人误识率
     */
    private fun scoreAgainstProfile(normCandidate: FloatArray, p: VoiceProfile): Float {
        if (p.embedding.size != normCandidate.size) return -1f
        val centroidScore = cosineSimilarity(normCandidate, p.embedding)
        val total = p.manualTemplates.size + p.learnedTemplates.size
        if (total <= 1) return centroidScore

        var best1 = -1f
        var best2 = -1f
        fun consider(vec: FloatArray) {
            if (vec.size != normCandidate.size) return
            val s = cosineSimilarity(normCandidate, vec)
            if (s > best1) {
                best2 = best1
                best1 = s
            } else if (s > best2) {
                best2 = s
            }
        }
        for (v in p.manualTemplates) consider(v)
        for (v in p.learnedTemplates) consider(v)
        val top2Avg = if (best2 > -0.5f) (best1 + best2) * 0.5f else best1
        return 0.50f * best1 + 0.25f * top2Avg + 0.25f * centroidScore
    }

    /**
     * 无磁盘 I/O 内存级多原型声纹比对（供滑动窗口实时声纹提纯高频调用）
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
            val s = scoreAgainstProfile(norm, p)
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
        return DeskVoiceProtocol.cosineSimilarity(a, b)
    }
}
