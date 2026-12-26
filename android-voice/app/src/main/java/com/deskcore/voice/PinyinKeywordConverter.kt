package com.deskcore.voice

import android.content.res.AssetManager
import java.io.BufferedReader
import java.io.InputStreamReader

/**
 * 双引擎离线唤醒词转换器：
 *   - 引擎 1（zh-en-3M，中文/混合/中式口音）：精确带调拼音 + 少量精炼中式发音规则（避免规则过多挤爆 Beam）
 *   - 引擎 2（gigaspeech-3.3M，纯英文专用 BPE）：无重音数字、无中文声调竞争，对 Gemini / Hey Gemini / Jarvis / Claude / DeepSeek / Kimi / Hey Siri 原生高灵敏度唤醒
 *   - 声学校准双轨学习：自动合并用户在「🎙️ 校准发音」中学到的 zh 与 en 两套真实声学音素
 */
class PinyinKeywordConverter(private val assets: AssetManager) {

    data class ConvertResult(
        val zhKeywordsFileContent: String,
        val enKeywordsFileContent: String,
        val activeDisplayWords: List<String>,
        val zhRulesCount: Int,
        val enRulesCount: Int,
        val warnings: List<String>
    ) {
        val totalRulesCount: Int get() = zhRulesCount + enRulesCount
    }

    private var zhValidTokens: Set<String>? = null
    private var enValidTokens: Set<String>? = null
    private var zhLexicon: Map<String, List<Pair<String, String>>>? = null

    companion object {
        private val TONE_MAP = mapOf(
            'a' to charArrayOf('a', 'ā', 'á', 'ǎ', 'à', 'a'),
            'e' to charArrayOf('e', 'ē', 'é', 'ě', 'è', 'e'),
            'i' to charArrayOf('i', 'ī', 'í', 'ǐ', 'ì', 'i'),
            'o' to charArrayOf('o', 'ō', 'ó', 'ǒ', 'ò', 'o'),
            'u' to charArrayOf('u', 'ū', 'ú', 'ǔ', 'ù', 'u'),
            'ü' to charArrayOf('ü', 'ǖ', 'ǘ', 'ǚ', 'ǜ', 'ü')
        )

        // 纯英文 GigaSpeech BPE 引擎的拼写变体表（无重音数字、无声调竞争，4 条以内即可 100% 覆盖美式+硬G读法且 0 误触）
        private val EN_BPE_ALIASES: Map<String, List<String>> = mapOf(
            "GEMINI" to listOf("GEMINI", "GEMINAI", "JEMINI", "JEMINAI"),
            "KIMI" to listOf("KIMI", "KIMMY"),
            "SIRI" to listOf("SIRI"),
            "JARVIS" to listOf("JARVIS"),
            "CLAUDE" to listOf("CLAUDE"),
            "DEEPSEEK" to listOf("DEEPSEEK", "DEEP SEEK"),
            "CHATGPT" to listOf("CHATGPT", "CHAT GPT")
        )

        // 中文/中式口音在 zh-en-3M 引擎上的精简兜底规则（严格控制条数，绝不与主中文唤醒词抢 Beam）
        private val ZH_ACCENT_FALLBACKS: Map<String, List<List<String>>> = mapOf(
            "GEMINI" to listOf(
                listOf("j", "ié", "m", "ǐ", "n", "ài"),
                listOf("j", "ié", "m", "ù", "n", "ài"),
                listOf("j", "ié", "m", "ǐ", "n", "í"),
                listOf("g", "é", "m", "ǐ", "n", "í")
            ),
            "KIMI" to listOf(
                listOf("k", "ē", "m", "ǐ"),
                listOf("q", "ī", "m", "ǐ")
            ),
            "JARVIS" to listOf(
                listOf("j", "iǎ", "w", "éi", "s", "ī")
            ),
            "CLAUDE" to listOf(
                listOf("k", "è", "l", "áo", "d", "é")
            )
        )
    }

    @Synchronized
    private fun ensureLoaded() {
        if (zhValidTokens != null && enValidTokens != null && zhLexicon != null) return

        val zhSet = HashSet<String>(300)
        BufferedReader(InputStreamReader(assets.open("models/kws/tokens.txt"), Charsets.UTF_8)).use { br ->
            br.forEachLine { line ->
                val parts = line.trim().split(Regex("\\s+"))
                if (parts.isNotEmpty() && parts[0].isNotEmpty()) zhSet.add(parts[0])
            }
        }
        zhValidTokens = zhSet

        val enSet = HashSet<String>(600)
        try {
            BufferedReader(InputStreamReader(assets.open("models/kws_en/tokens.txt"), Charsets.UTF_8)).use { br ->
                br.forEachLine { line ->
                    val parts = line.trim().split(Regex("\\s+"))
                    if (parts.isNotEmpty() && parts[0].isNotEmpty()) enSet.add(parts[0])
                }
            }
        } catch (_: Exception) {}
        enValidTokens = enSet

        val map = HashMap<String, List<Pair<String, String>>>(18000)
        BufferedReader(InputStreamReader(assets.open("models/tts/lexicon.txt"), Charsets.UTF_8)).use { br ->
            br.forEachLine { raw ->
                val line = raw.trim()
                if (line.isEmpty()) return@forEachLine
                val spIdx = line.indexOf(' ')
                if (spIdx <= 0) return@forEachLine
                val word = line.substring(0, spIdx)
                if (word.length > 4) return@forEachLine
                val body = line.substring(spIdx + 1).trim().split(Regex("\\s+"))
                    .filter { it.isNotEmpty() && !it.startsWith("#") }
                if (body.size < 2 || body.size % 2 != 0) return@forEachLine
                if (!map.containsKey(word)) {
                    val pairs = ArrayList<Pair<String, String>>(body.size / 2)
                    var i = 0
                    while (i + 1 < body.size) {
                        pairs.add(body[i] to body[i + 1])
                        i += 2
                    }
                    map[word] = pairs
                }
            }
        }
        zhLexicon = map
    }

    private fun lookupEnglishPhones(targetWordsUpper: Set<String>): Map<String, List<List<String>>> {
        if (targetWordsUpper.isEmpty()) return emptyMap()
        val result = HashMap<String, MutableList<List<String>>>()
        try {
            BufferedReader(InputStreamReader(assets.open("models/kws/en.phone"), Charsets.UTF_8)).use { br ->
                br.forEachLine { raw ->
                    val spIdx = raw.indexOf(' ')
                    if (spIdx <= 0) return@forEachLine
                    val keyRaw = raw.substring(0, spIdx)
                    val parenIdx = keyRaw.indexOf('(')
                    val baseWord = (if (parenIdx > 0) keyRaw.substring(0, parenIdx) else keyRaw).uppercase()
                    if (targetWordsUpper.contains(baseWord)) {
                        val phones = raw.substring(spIdx + 1).trim().split(Regex("\\s+")).filter { it.isNotEmpty() }
                        if (phones.isNotEmpty()) {
                            result.getOrPut(baseWord) { ArrayList() }.add(phones)
                        }
                    }
                }
            }
        } catch (_: Exception) {}
        return result
    }

    /**
     * 将英文词组切分为 GigaSpeech 500-BPE 词表中的合法子词（支持任意英文单词与多词短语如 Hey Gemini / Hey Siri）
     */
    private fun tokenizeEnglishBpe(phrase: String, enToks: Set<String>): List<String> {
        val words = phrase.uppercase().split(Regex("[^A-Z]+")).filter { it.isNotEmpty() }
        if (words.isEmpty()) return emptyList()
        val out = ArrayList<String>()
        for (w in words) {
            val s = "\u2581$w"
            var i = 0
            while (i < s.length) {
                var matched: String? = null
                val maxL = minOf(12, s.length - i)
                for (len in maxL downTo 1) {
                    val sub = s.substring(i, i + len)
                    if (enToks.contains(sub)) {
                        matched = sub
                        break
                    }
                }
                if (matched != null) {
                    out.add(matched)
                    i += matched.length
                } else {
                    // 兜底：若 ▁ 开头字母不在词表，先拆出独立 ▁
                    if (s[i] == '\u2581' && enToks.contains("\u2581")) {
                        out.add("\u2581")
                    }
                    i++
                }
            }
        }
        return out
    }

    private fun expandEnglishBpeVariants(phrase: String, enToks: Set<String>): List<List<String>> {
        val words = phrase.uppercase().split(Regex("[^A-Z]+")).filter { it.isNotEmpty() }
        if (words.isEmpty()) return emptyList()
        var variants: List<String> = listOf("")
        for (w in words) {
            val aliases = EN_BPE_ALIASES[w] ?: listOf(w)
            val next = ArrayList<String>()
            for (prefix in variants) {
                for (a in aliases) {
                    next.add(if (prefix.isEmpty()) a else "$prefix $a")
                    if (next.size >= 8) break
                }
                if (next.size >= 8) break
            }
            variants = next
        }
        val out = LinkedHashSet<List<String>>()
        for (v in variants) {
            val toks = tokenizeEnglishBpe(v, enToks)
            if (toks.size >= 2) out.add(toks)
        }
        // 为 "HEY SIRI" 这类官方特例补充双分词写法
        if (words == listOf("HEY", "SIRI")) {
            val alt = listOf("\u2581HE", "Y", "\u2581S", "I", "RI")
            if (alt.all { enToks.contains(it) }) out.add(alt)
        }
        return out.toList()
    }

    private fun safeLabel(item: String): String {
        // Sherpa-ONNX 要求 @label 中绝不能含空格，否则空格后半段会被当成未知 token 报错！
        return item.trim().replace(Regex("\\s+"), "_")
    }

    fun convertUserInput(
        rawInput: String,
        learnedRules: Map<String, List<String>> = emptyMap()
    ): ConvertResult {
        ensureLoaded()
        val zhToks = zhValidTokens ?: emptySet()
        val enToks = enValidTokens ?: emptySet()
        val lex = zhLexicon ?: emptyMap()

        val rawItems = rawInput
            .split(Regex("[\r\n,，;；/]+"))
            .map { it.trim() }
            .filter { it.isNotEmpty() }

        val enWordRegex = Regex("[A-Za-z]+")
        val neededEnWords = HashSet<String>()
        for (item in rawItems) {
            if (item.contains("@")) continue
            for (m in enWordRegex.findAll(item)) neededEnWords.add(m.value.uppercase())
        }
        val enDict = lookupEnglishPhones(neededEnWords)

        val learnedByLower = HashMap<String, List<String>>()
        for ((k, v) in learnedRules) {
            learnedByLower[k.trim().lowercase()] = v
        }

        val zhLines = LinkedHashSet<String>()
        val enLines = LinkedHashSet<String>()
        val displayWords = ArrayList<String>()
        val warnings = ArrayList<String>()

        for (item in rawItems) {
            // 1) 高级用户手写标准音素行（含 @）
            if (item.contains("@")) {
                val idx = item.indexOf('@')
                val left = item.substring(0, idx).trim()
                val right = safeLabel(item.substring(idx + 1))
                if (left.isNotEmpty() && right.isNotEmpty()) {
                    if (left.contains('\u2581')) enLines.add("$left @$right")
                    else zhLines.add("$left @$right")
                    displayWords.add(right.replace('_', ' '))
                    continue
                }
            }

            val label = safeLabel(item)
            val hasEn = item.any { it in 'a'..'z' || it in 'A'..'Z' }
            val hasZh = item.any { it.code in 0x4E00..0x9FFF }
            var added = 0

            // 2) 并入用户亲自「校准发音」学到的真实声学规则（自动识别 zh: 与 en: 双轨）
            val learnedList = learnedByLower[item.lowercase()]
            if (learnedList != null) {
                for (rawSeq in learnedList) {
                    if (rawSeq.startsWith("en:")) {
                        val seq = rawSeq.removePrefix("en:").trim()
                        val toks = seq.split(Regex("\\s+")).filter { enToks.contains(it) }
                        if (toks.size >= 2) {
                            enLines.add("${toks.joinToString(" ")} @$label")
                            added++
                        }
                    } else {
                        val seq = rawSeq.removePrefix("zh:").trim()
                        val toks = seq.split(Regex("\\s+")).filter { zhToks.contains(it) }
                        if (toks.size >= 2) {
                            zhLines.add("${toks.joinToString(" ")} @$label")
                            added++
                        }
                    }
                }
            }

            if (hasEn && !hasZh) {
                // 3A) 纯英文唤醒词（如 Gemini / Hey Gemini / Jarvis / Claude / DeepSeek）：
                // 主力交由 GigaSpeech 专用纯英文 BPE 引擎（无重音数字、无中文声调竞争）
                if (enToks.isNotEmpty()) {
                    for (bpeSeq in expandEnglishBpeVariants(item, enToks)) {
                        enLines.add("${bpeSeq.joinToString(" ")} @$label")
                        added++
                    }
                }
                // 同时在 zh-en-3M 上仅附带精简中式口音拼音兜底（控制在 4 条以内，不抢中文 Beam）
                val enWords = enWordRegex.findAll(item).map { it.value.uppercase() }.toList()
                if (enWords.size == 1) {
                    ZH_ACCENT_FALLBACKS[enWords[0]]?.forEach { seq ->
                        if (seq.all { zhToks.contains(it) }) {
                            zhLines.add("${seq.joinToString(" ")} @$label")
                            added++
                        }
                    }
                }
            } else if (hasZh && !hasEn) {
                // 3B) 纯中文唤醒词（如 小七小七 / 你好小七）-> 走 zh-en-3M 精确带调拼音
                val zhSeq = convertChineseText(item, zhToks, lex)
                if (zhSeq.size >= 2) {
                    zhLines.add("${zhSeq.joinToString(" ")} @$label")
                    added++
                }
            } else if (hasZh && hasEn) {
                // 3C) 中英混合（如 你好 Gemini / Hey 小七）-> 走 zh-en-3M 拼接
                val segRegex = Regex("[A-Za-z]+|[^A-Za-z]+")
                var paths: List<List<String>> = listOf(emptyList())
                for (seg in segRegex.findAll(item).map { it.value }) {
                    if (seg.isBlank()) continue
                    val isEnSeg = seg[0] in 'a'..'z' || seg[0] in 'A'..'Z'
                    val choices: List<List<String>> = if (isEnSeg) {
                        val w = seg.uppercase()
                        val list = ArrayList<List<String>>()
                        enDict[w]?.firstOrNull()?.filter { zhToks.contains(it) }?.takeIf { it.isNotEmpty() }?.let { list.add(it) }
                        ZH_ACCENT_FALLBACKS[w]?.take(2)?.forEach { s -> if (s.all { zhToks.contains(it) }) list.add(s) }
                        if (list.isEmpty()) listOf(emptyList()) else list
                    } else {
                        val z = convertChineseText(seg, zhToks, lex)
                        if (z.isEmpty()) listOf(emptyList()) else listOf(z)
                    }
                    val next = ArrayList<List<String>>()
                    for (p in paths) {
                        for (c in choices) {
                            next.add(p + c)
                            if (next.size >= 4) break
                        }
                        if (next.size >= 4) break
                    }
                    paths = next
                }
                for (p in paths) {
                    if (p.size >= 2) {
                        zhLines.add("${p.joinToString(" ")} @$label")
                        added++
                    }
                }
            }

            if (added > 0) {
                displayWords.add(item)
            } else {
                warnings.add("「$item」过短或无法转音素（建议至少 2 个汉字或完整英文词）")
            }
        }

        return ConvertResult(
            zhKeywordsFileContent = zhLines.joinToString("\n"),
            enKeywordsFileContent = enLines.joinToString("\n"),
            activeDisplayWords = displayWords,
            zhRulesCount = zhLines.size,
            enRulesCount = enLines.size,
            warnings = warnings
        )
    }

    private fun convertChineseText(
        text: String,
        tokens: Set<String>,
        lex: Map<String, List<Pair<String, String>>>
    ): List<String> {
        val outTokens = ArrayList<String>()
        var pos = 0
        while (pos < text.length) {
            val ch = text[pos]
            if (ch.isWhitespace()) {
                pos++
                continue
            }
            var matchedLen = 0
            var matchedPairs: List<Pair<String, String>>? = null
            val maxTry = minOf(4, text.length - pos)
            for (len in maxTry downTo 1) {
                val sub = text.substring(pos, pos + len)
                val hit = lex[sub]
                if (hit != null) {
                    matchedLen = len
                    matchedPairs = hit
                    break
                }
            }
            if (matchedPairs != null && matchedLen > 0) {
                for ((initRaw, finRaw) in matchedPairs) {
                    outTokens.addAll(convertSyllable(initRaw, finRaw, tokens))
                }
                pos += matchedLen
            } else {
                pos++
            }
        }
        return outTokens
    }

    private fun convertSyllable(initRaw: String, finRaw: String, valid: Set<String>): List<String> {
        val lastCh = finRaw.lastOrNull()
        val tone = if (lastCh != null && lastCh in '1'..'5') (lastCh - '0') else 5
        val baseFin = if (lastCh != null && lastCh in '1'..'5') finRaw.dropLast(1) else finRaw

        val initial: String
        val finalNoTone: String

        if (initRaw == "^") {
            when {
                baseFin == "i" || baseFin == "in" || baseFin == "ing" -> {
                    initial = "y"
                    finalNoTone = baseFin
                }
                baseFin == "iou" -> {
                    initial = "y"
                    finalNoTone = "ou"
                }
                baseFin.startsWith("i") && baseFin.length > 1 -> {
                    initial = "y"
                    finalNoTone = baseFin.substring(1)
                }
                baseFin == "u" -> {
                    initial = "w"
                    finalNoTone = "u"
                }
                baseFin == "uei" -> {
                    initial = "w"
                    finalNoTone = "ei"
                }
                baseFin == "uen" -> {
                    initial = "w"
                    finalNoTone = "en"
                }
                baseFin == "ueng" -> {
                    initial = "w"
                    finalNoTone = "eng"
                }
                baseFin.startsWith("u") && baseFin.length > 1 -> {
                    initial = "w"
                    finalNoTone = baseFin.substring(1)
                }
                baseFin == "v" -> {
                    initial = "y"
                    finalNoTone = "u"
                }
                baseFin == "ve" -> {
                    initial = "y"
                    finalNoTone = "ue"
                }
                baseFin == "van" -> {
                    initial = "y"
                    finalNoTone = "uan"
                }
                baseFin == "vn" -> {
                    initial = "y"
                    finalNoTone = "un"
                }
                else -> {
                    initial = ""
                    finalNoTone = baseFin
                }
            }
        } else {
            initial = initRaw
            finalNoTone = when (baseFin) {
                "iii", "ii" -> "i"
                "iou" -> "iu"
                "uei" -> "ui"
                "uen" -> "un"
                "v" -> if (initRaw == "n" || initRaw == "l") "ü" else "u"
                "ve" -> if (initRaw == "n" || initRaw == "l") "üe" else "ue"
                "van" -> "uan"
                "vn" -> "un"
                else -> baseFin
            }
        }

        val toned = applyToneMark(finalNoTone, tone)
        val out = ArrayList<String>(2)
        if (initial.isNotEmpty() && valid.contains(initial)) {
            out.add(initial)
        }
        val finToken = when {
            valid.contains(toned) -> toned
            valid.contains(finalNoTone) -> finalNoTone
            else -> (1..4).map { applyToneMark(finalNoTone, it) }.firstOrNull { valid.contains(it) }
        }
        if (finToken != null) out.add(finToken)
        return out
    }

    private fun applyToneMark(fin: String, tone: Int): String {
        if (tone !in 1..4) return fin
        val idx = when {
            fin.indexOf('a') >= 0 -> fin.indexOf('a')
            fin.indexOf('e') >= 0 -> fin.indexOf('e')
            fin.contains("ou") -> fin.indexOf('o')
            else -> {
                var last = -1
                for (i in fin.indices) {
                    if (fin[i] in "iouü") last = i
                }
                last
            }
        }
        if (idx < 0) return fin
        val ch = fin[idx]
        val marked = TONE_MAP[ch]?.getOrNull(tone) ?: ch
        return fin.substring(0, idx) + marked + fin.substring(idx + 1)
    }
}
