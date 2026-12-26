package com.deskcore.voice

import android.content.res.AssetManager
import java.io.BufferedReader
import java.io.InputStreamReader

/**
 * 原生中英双语唤醒词转换器（适配官方 sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20）
 *   1) 中文：复用 models/tts/lexicon.txt（6.6 万中文词条）转精确带调声韵母
 *   2) 英文：直查官方 models/kws/en.phone（12.6 万词 CMU ARPABET 音素词典），支持多读音变体与复合词拆分（如 DeepSeek = DEEP + SEEK）
 *   3) 中英混合：如 "你好 Gemini"、"Hey 小七" 自动无缝拼接在同一条双语音素序列中
 *   4) 高级用法：直接输入标准 Sherpa 音素行（含 @）原样透传
 */
class PinyinKeywordConverter(private val assets: AssetManager) {

    data class ConvertResult(
        val keywordsFileContent: String,
        val activeDisplayWords: List<String>,
        val totalRulesCount: Int,
        val warnings: List<String>
    )

    private var validTokens: Set<String>? = null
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

        // 额外补充 CMU 词典未收录的新词，以及高频唤醒词的常见多读音变体（全为 tokens.txt 内合法 ARPABET 音素）
        private val EN_EXTRA_ARPABET: Map<String, List<List<String>>> = mapOf(
            "GEMINI" to listOf(
                listOf("JH", "EH1", "M", "AH0", "N", "AY2"), // 标准美式 Gem-i-nai
                listOf("JH", "EH1", "M", "IH0", "N", "AY1"), // 重尾音变体
                listOf("JH", "EH1", "M", "AH0", "N", "IY0"), // 中式常见读法 Gem-i-ni
                listOf("JH", "EH1", "M", "IH0", "N", "IY0")
            ),
            "KIMI" to listOf(
                listOf("K", "IH1", "M", "IY0"),
                listOf("K", "IY1", "M", "IY0")
            ),
            "DEEPSEEK" to listOf(
                listOf("D", "IY1", "P", "S", "IY1", "K")
            ),
            "CHATGPT" to listOf(
                listOf("CH", "AE1", "T", "JH", "IY1", "P", "IY1", "T", "IY1")
            ),
            "GPT" to listOf(
                listOf("JH", "IY1", "P", "IY1", "T", "IY1")
            ),
            "AI" to listOf(
                listOf("EY1", "AY1")
            ),
            "OK" to listOf(
                listOf("OW1", "K", "EY1"),
                listOf("OW2", "K", "EY1")
            ),
            "HEY" to listOf(
                listOf("HH", "EY1")
            ),
            "SIRI" to listOf(
                listOf("S", "IH1", "R", "IY0"),
                listOf("S", "IY1", "R", "IY0")
            ),
            "CLAUDE" to listOf(
                listOf("K", "L", "AO1", "D")
            ),
            "JARVIS" to listOf(
                listOf("JH", "AA1", "R", "V", "AH0", "S"),
                listOf("JH", "AA1", "R", "V", "IH0", "S")
            ),
            "MIKO" to listOf(
                listOf("M", "IY1", "K", "OW0")
            )
        )

        // 兜底英文音素规则（仅用于既不在 12.6 万 en.phone 词典里、也拆不出子词的极生僻自造英文名）
        private val FALLBACK_LETTER_PHONES: List<Pair<String, List<String>>> = listOf(
            "tion" to listOf("SH", "AH0", "N"),
            "ch" to listOf("CH"), "sh" to listOf("SH"), "th" to listOf("TH"),
            "ph" to listOf("F"), "ng" to listOf("NG"), "ck" to listOf("K"),
            "ee" to listOf("IY1"), "oo" to listOf("UW1"), "ai" to listOf("EY1"),
            "ay" to listOf("EY1"), "ou" to listOf("AW1"), "ow" to listOf("OW1"),
            "er" to listOf("ER0"), "ar" to listOf("AA1", "R"), "or" to listOf("AO1", "R"),
            "a" to listOf("AE1"), "e" to listOf("EH1"), "i" to listOf("IH0"),
            "o" to listOf("OW1"), "u" to listOf("AH0"), "y" to listOf("IY0"),
            "b" to listOf("B"), "c" to listOf("K"), "d" to listOf("D"), "f" to listOf("F"),
            "g" to listOf("G"), "h" to listOf("HH"), "j" to listOf("JH"), "k" to listOf("K"),
            "l" to listOf("L"), "m" to listOf("M"), "n" to listOf("N"), "p" to listOf("P"),
            "q" to listOf("K"), "r" to listOf("R"), "s" to listOf("S"), "t" to listOf("T"),
            "v" to listOf("V"), "w" to listOf("W"), "x" to listOf("K", "S"), "z" to listOf("Z")
        )
    }

    @Synchronized
    private fun ensureLoaded() {
        if (validTokens != null && zhLexicon != null) return

        val tokSet = HashSet<String>(300)
        BufferedReader(InputStreamReader(assets.open("models/kws/tokens.txt"), Charsets.UTF_8)).use { br ->
            br.forEachLine { line ->
                val parts = line.trim().split(Regex("\\s+"))
                if (parts.isNotEmpty() && parts[0].isNotEmpty()) tokSet.add(parts[0])
            }
        }
        validTokens = tokSet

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

    /**
     * 按需单次流式扫描 12.6 万词官方 en.phone，只取出本次唤醒词里用到的英文单词（~40ms，0 常驻内存）
     */
    private fun lookupEnglishPhones(targetWordsUpper: Set<String>): Map<String, List<List<String>>> {
        if (targetWordsUpper.isEmpty()) return emptyMap()
        val result = HashMap<String, MutableList<List<String>>>()
        try {
            BufferedReader(InputStreamReader(assets.open("models/kws/en.phone"), Charsets.UTF_8)).use { br ->
                br.forEachLine { raw ->
                    val spIdx = raw.indexOf(' ')
                    if (spIdx <= 0) return@forEachLine
                    val keyRaw = raw.substring(0, spIdx)
                    // 兼容如 WORD(2) 形式的多读音词条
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

    fun convertUserInput(rawInput: String): ConvertResult {
        ensureLoaded()
        val tokens = validTokens ?: emptySet()
        val lex = zhLexicon ?: emptyMap()

        val rawItems = rawInput
            .split(Regex("[\r\n,，;；/]+"))
            .map { it.trim() }
            .filter { it.isNotEmpty() }

        // 预先收集所有待查询的英文单词及潜在两段复合词子词（如 DeepSeek -> DEEP / SEEK）
        val enRegex = Regex("[A-Za-z]+")
        val neededEnWords = HashSet<String>()
        for (item in rawItems) {
            if (item.contains("@")) continue
            for (m in enRegex.findAll(item)) {
                val w = m.value.uppercase()
                neededEnWords.add(w)
                if (w.length >= 6) {
                    for (split in 3..(w.length - 3)) {
                        neededEnWords.add(w.substring(0, split))
                        neededEnWords.add(w.substring(split))
                    }
                }
            }
        }
        val enDict = lookupEnglishPhones(neededEnWords)

        val lines = LinkedHashSet<String>()
        val displayWords = ArrayList<String>()
        val warnings = ArrayList<String>()

        for (item in rawItems) {
            // 1) 高级用户直接输入标准 Sherpa 音素行（含 @）
            if (item.contains("@")) {
                val idx = item.indexOf('@')
                val left = item.substring(0, idx).trim()
                val right = item.substring(idx + 1).trim()
                if (left.isNotEmpty() && right.isNotEmpty()) {
                    lines.add("$left @$right")
                    displayWords.add(right)
                    continue
                }
            }

            // 2) 按中英文分段转换并做笛卡尔展开（支持纯中文、纯英文、中英混合）
            val segRegex = Regex("[A-Za-z]+|[^A-Za-z]+")
            val segments = segRegex.findAll(item).map { it.value }.toList()
            var tokenPaths: List<List<String>> = listOf(emptyList())

            for (seg in segments) {
                val isEn = seg.isNotEmpty() && (seg[0] in 'a'..'z' || seg[0] in 'A'..'Z')
                val choices: List<List<String>> = if (isEn) {
                    resolveEnglishWordPhones(seg.uppercase(), enDict, tokens)
                } else {
                    val zhToks = convertChineseText(seg, tokens, lex)
                    if (zhToks.isEmpty()) listOf(emptyList()) else listOf(zhToks)
                }

                val next = ArrayList<List<String>>(minOf(6, tokenPaths.size * choices.size))
                outer@ for (prefix in tokenPaths) {
                    for (c in choices) {
                        val merged = ArrayList<String>(prefix.size + c.size)
                        merged.addAll(prefix)
                        merged.addAll(c)
                        next.add(merged)
                        if (next.size >= 6) break@outer
                    }
                }
                tokenPaths = next
            }

            var added = 0
            for (path in tokenPaths) {
                if (path.size >= 2) {
                    lines.add("${path.joinToString(" ")} @$item")
                    added++
                }
            }

            if (added > 0) {
                displayWords.add(item)
            } else {
                warnings.add("「$item」过短或无法转双语音素（建议至少 2 个汉字或英文词）")
            }
        }

        return ConvertResult(
            keywordsFileContent = lines.joinToString("\n"),
            activeDisplayWords = displayWords,
            totalRulesCount = lines.size,
            warnings = warnings
        )
    }

    private fun resolveEnglishWordPhones(
        wordUpper: String,
        enDict: Map<String, List<List<String>>>,
        valid: Set<String>
    ): List<List<String>> {
        val out = LinkedHashSet<List<String>>()

        // 1) 优先加入预设多读音（如 Gemini 兼顾美式 Gem-i-nai 与中式 Gem-i-ni）
        EN_EXTRA_ARPABET[wordUpper]?.forEach { seq ->
            val filtered = seq.filter { valid.contains(it) }
            if (filtered.isNotEmpty()) out.add(filtered)
        }

        // 2) 加入 12.6 万词官方 en.phone 精准读音
        enDict[wordUpper]?.forEach { seq ->
            val filtered = seq.filter { valid.contains(it) }
            if (filtered.isNotEmpty()) out.add(filtered)
        }

        // 3) 复合词自动拆分（如 DEEPSEEK -> DEEP + SEEK）
        if (out.isEmpty() && wordUpper.length >= 6) {
            for (split in 3..(wordUpper.length - 3)) {
                val left = enDict[wordUpper.substring(0, split)]?.firstOrNull()
                val right = enDict[wordUpper.substring(split)]?.firstOrNull()
                if (left != null && right != null) {
                    val combined = (left + right).filter { valid.contains(it) }
                    if (combined.isNotEmpty()) {
                        out.add(combined)
                        break
                    }
                }
            }
        }

        // 4) 极少数自造生僻词兜底 ARPABET 规则转写
        if (out.isEmpty()) {
            val low = wordUpper.lowercase()
            val seq = ArrayList<String>()
            var pos = 0
            while (pos < low.length) {
                var matched = false
                for ((pat, phones) in FALLBACK_LETTER_PHONES) {
                    if (low.startsWith(pat, pos)) {
                        for (p in phones) if (valid.contains(p)) seq.add(p)
                        pos += pat.length
                        matched = true
                        break
                    }
                }
                if (!matched) pos++
            }
            if (seq.isNotEmpty()) out.add(seq)
        }

        return if (out.isEmpty()) listOf(emptyList()) else out.toList().take(4)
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
