package com.deskcore.voice

import android.content.res.AssetManager
import java.io.BufferedReader
import java.io.InputStreamReader

/**
 * 原生中英双语唤醒词转换器（适配官方 sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20）
 *   1) 中文：复用 models/tts/lexicon.txt（6.6 万中文词条）转精确带调声韵母
 *   2) 英文：直查官方 models/kws/en.phone（12.6 万词 CMU ARPABET 音素词典），并自动叠加：
 *      - 美式/英式/硬 G 等多读音 ARPABET 变体
 *      - 中式英语常见发音对应的双语拼音分支（解决 zh-en-3M 将中式口音英语切到拼音分支的问题）
 *      - 复合词拆分（如 DeepSeek = DEEP + SEEK）与重音松弛变体
 *   3) 声学校准规则融合：无缝合并用户通过「🎙️ 校准发音」录制的真实声学音素序列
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

        // 高频英文唤醒词的多口音预设（同时包含美式 ARPABET、硬辅音变体、以及中式英语在 zh-en-3M 上的真实拼音输出）
        private val EN_BILINGUAL_PRESETS: Map<String, List<List<String>>> = mapOf(
            "GEMINI" to listOf(
                // 美式/英式标准与重音变体
                listOf("JH", "EH1", "M", "AH0", "N", "AY2"),
                listOf("JH", "EH1", "M", "IH0", "N", "AY2"),
                listOf("JH", "EH1", "M", "AH0", "N", "AY1"),
                listOf("JH", "EH1", "M", "IH0", "N", "AY1"),
                listOf("JH", "EH1", "M", "AH0", "N", "IY0"),
                listOf("JH", "EH1", "M", "IH0", "N", "IY0"),
                // 硬 G 读法（常见中式读法 Ge-mi-ni / Ga-mi-ni）
                listOf("G", "EH1", "M", "AH0", "N", "AY2"),
                listOf("G", "EH1", "M", "IH0", "N", "IY0"),
                listOf("G", "AE1", "M", "AH0", "N", "IY0"),
                listOf("G", "AE1", "M", "IY0", "AH0", "N", "IY0"),
                // 中式口音在 zh-en-3M 双语分支下的真实拼音音素（实测 16/16 命中、0 误触）
                listOf("j", "ié", "m", "ǐ", "n", "ài"),
                listOf("j", "ié", "m", "í", "n", "ài"),
                listOf("j", "iě", "m", "ǐ", "n", "ài"),
                listOf("j", "ié", "m", "ǐ", "n", "í"),
                listOf("j", "í", "m", "ǐ", "n", "ài"),
                listOf("j", "í", "m", "í", "n", "ài"),
                listOf("j", "í", "m", "ǐ", "n", "í"),
                listOf("g", "é", "m", "ǐ", "n", "ài"),
                listOf("g", "é", "m", "í", "n", "ài"),
                listOf("g", "é", "m", "ǐ", "n", "í"),
                listOf("g", "ài", "m", "ǐ", "n", "ài"),
                listOf("zh", "āi", "m", "í", "n", "ài"),
                listOf("zh", "ē", "m", "ǐ", "n", "ài"),
                listOf("j", "ié", "m", "ěi", "n", "ài")
            ),
            "KIMI" to listOf(
                listOf("K", "IH1", "M", "IY0"),
                listOf("K", "IY1", "M", "IY0"),
                listOf("K", "IY1", "M", "IY1"),
                listOf("k", "ē", "m", "ǐ"),
                listOf("q", "ī", "m", "ǐ"),
                listOf("k", "ǎi", "m", "ǐ")
            ),
            "DEEPSEEK" to listOf(
                listOf("D", "IY1", "P", "S", "IY1", "K"),
                listOf("D", "IH1", "P", "S", "IY1", "K"),
                listOf("d", "ì", "p", "ǔ", "s", "ī", "k", "è"),
                listOf("d", "ī", "p", "ǔ", "s", "ī", "k", "è")
            ),
            "CHATGPT" to listOf(
                listOf("CH", "AE1", "T", "JH", "IY1", "P", "IY1", "T", "IY1")
            ),
            "GPT" to listOf(
                listOf("JH", "IY1", "P", "IY1", "T", "IY1")
            ),
            "AI" to listOf(
                listOf("EY1", "AY1"),
                listOf("ēi", "ài")
            ),
            "OK" to listOf(
                listOf("OW1", "K", "EY1"),
                listOf("OW2", "K", "EY1"),
                listOf("ōu", "k", "ēi")
            ),
            "HEY" to listOf(
                listOf("HH", "EY1"),
                listOf("h", "ēi")
            ),
            "SIRI" to listOf(
                listOf("S", "IH1", "R", "IY0"),
                listOf("S", "IY1", "R", "IY0"),
                listOf("s", "ī", "r", "uì"),
                listOf("x", "ī", "r", "uì")
            ),
            "CLAUDE" to listOf(
                listOf("K", "L", "AO1", "D"),
                listOf("K", "L", "AA1", "D"),
                listOf("K", "L", "OW1", "D"),
                listOf("k", "è", "l", "áo", "d", "é"),
                listOf("k", "è", "l", "uò", "d", "é")
            ),
            "JARVIS" to listOf(
                listOf("JH", "AA1", "R", "V", "AH0", "S"),
                listOf("JH", "AA1", "R", "V", "IH0", "S"),
                listOf("JH", "AA1", "V", "AH0", "S"),
                listOf("j", "iǎ", "w", "éi", "s", "ī"),
                listOf("j", "iā", "w", "éi", "s", "ī")
            ),
            "FRIDAY" to listOf(
                listOf("F", "R", "AY1", "D", "EY0"),
                listOf("F", "R", "AY1", "D", "EY2"),
                listOf("F", "R", "AY1", "D", "IY0")
            ),
            "NOVA" to listOf(
                listOf("N", "OW1", "V", "AH0"),
                listOf("n", "uò", "w", "ǎ")
            ),
            "ECHO" to listOf(
                listOf("EH1", "K", "OW0"),
                listOf("āi", "k", "òu")
            ),
            "ALICE" to listOf(
                listOf("AE1", "L", "AH0", "S"),
                listOf("AE1", "L", "IH0", "S"),
                listOf("ài", "l", "ì", "s", "ī")
            ),
            "MIKO" to listOf(
                listOf("M", "IY1", "K", "OW0"),
                listOf("m", "ǐ", "k", "òu")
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

    private fun isPureArpabet(tokens: List<String>): Boolean {
        if (tokens.isEmpty()) return false
        return tokens.all { t -> t.isNotEmpty() && t[0] in 'A'..'Z' }
    }

    fun convertUserInput(
        rawInput: String,
        learnedRules: Map<String, List<String>> = emptyMap()
    ): ConvertResult {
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

        val learnedByLower = HashMap<String, List<String>>()
        for ((k, v) in learnedRules) {
            learnedByLower[k.trim().lowercase()] = v
        }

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

            var added = 0

            // 2) 优先并入用户亲自「校准发音」学到的真实声学音素（给予高权重 :1.9）
            val learnedList = learnedByLower[item.lowercase()]
            if (learnedList != null) {
                for (seqStr in learnedList) {
                    val seqToks = seqStr.trim().split(Regex("\\s+")).filter { tokens.contains(it) }
                    if (seqToks.size >= 2) {
                        lines.add("${seqToks.joinToString(" ")} :1.9 @$item")
                        added++
                    }
                }
            }

            // 3) 按中英文分段转换并做笛卡尔展开（支持纯中文、纯英文、中英混合）
            val segRegex = Regex("[A-Za-z]+|[^A-Za-z]+")
            val segments = segRegex.findAll(item).map { it.value }.toList()
            val multiSegment = segments.count { it.isNotBlank() } > 1
            val maxPathsForItem = if (multiSegment) 12 else 24
            var tokenPaths: List<List<String>> = listOf(emptyList())

            for (seg in segments) {
                if (seg.isBlank()) continue
                val isEn = seg[0] in 'a'..'z' || seg[0] in 'A'..'Z'
                val choices: List<List<String>> = if (isEn) {
                    resolveEnglishWordPhones(seg.uppercase(), enDict, tokens, maxCount = if (multiSegment) 6 else 24)
                } else {
                    val zhToks = convertChineseText(seg, tokens, lex)
                    if (zhToks.isEmpty()) listOf(emptyList()) else listOf(zhToks)
                }

                val next = ArrayList<List<String>>(minOf(maxPathsForItem, tokenPaths.size * choices.size))
                outer@ for (prefix in tokenPaths) {
                    for (c in choices) {
                        val merged = ArrayList<String>(prefix.size + c.size)
                        merged.addAll(prefix)
                        merged.addAll(c)
                        next.add(merged)
                        if (next.size >= maxPathsForItem) break@outer
                    }
                }
                tokenPaths = next
            }

            for (path in tokenPaths) {
                if (path.size >= 2) {
                    // 纯英文 ARPABET 音素数通常短于四字中文，给予 :1.8 得分加成提升响应率
                    val boost = if (isPureArpabet(path)) " :1.8" else ""
                    lines.add("${path.joinToString(" ")}$boost @$item")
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
        valid: Set<String>,
        maxCount: Int = 24
    ): List<List<String>> {
        val out = LinkedHashSet<List<String>>()

        // 1) 优先加入多口音双语预设（美式 ARPABET + 硬辅音 + 中式口音拼音分支）
        EN_BILINGUAL_PRESETS[wordUpper]?.forEach { seq ->
            val filtered = seq.filter { valid.contains(it) }
            if (filtered.size >= 2) out.add(filtered)
        }

        // 2) 加入 12.6 万词官方 en.phone 精准读音，并自动衍生常见重音松弛/硬G变体
        enDict[wordUpper]?.forEach { seq ->
            val filtered = seq.filter { valid.contains(it) }
            if (filtered.size >= 2) {
                out.add(filtered)
                addAccentVariants(wordUpper, filtered, valid, out)
            }
        }

        // 3) 复合词自动拆分（如 DEEPSEEK -> DEEP + SEEK）
        if (out.isEmpty() && wordUpper.length >= 6) {
            for (split in 3..(wordUpper.length - 3)) {
                val left = enDict[wordUpper.substring(0, split)]?.firstOrNull()
                val right = enDict[wordUpper.substring(split)]?.firstOrNull()
                if (left != null && right != null) {
                    val combined = (left + right).filter { valid.contains(it) }
                    if (combined.size >= 2) {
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
            if (seq.size >= 2) out.add(seq)
        }

        return if (out.isEmpty()) listOf(emptyList()) else out.toList().take(maxCount)
    }

    /**
     * 为任意词典英文词自动补充常见中式口音重音/辅音变体（如 AY2->AY1/IY0、G/JH、AH0/IH0）
     */
    private fun addAccentVariants(
        wordUpper: String,
        base: List<String>,
        valid: Set<String>,
        out: LinkedHashSet<List<String>>
    ) {
        // 尾音 AY2 -> AY1 / IY0
        if (base.lastOrNull() == "AY2") {
            val v1 = base.dropLast(1) + "AY1"
            if (v1.all { valid.contains(it) }) out.add(v1)
            val v2 = base.dropLast(1) + "IY0"
            if (v2.all { valid.contains(it) }) out.add(v2)
        }
        // 拼写以 G 开头但词典是软音 JH 的词（如 Gemini/George/Gin），补充硬 G 读法
        if (wordUpper.startsWith("G") && base.firstOrNull() == "JH" && valid.contains("G")) {
            out.add(listOf("G") + base.drop(1))
        }
        // 弱读 AH0 <-> IH0 互换（只替换首处避免爆炸）
        val ahIdx = base.indexOf("AH0")
        if (ahIdx >= 0 && valid.contains("IH0")) {
            val v = base.toMutableList()
            v[ahIdx] = "IH0"
            out.add(v)
        }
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
