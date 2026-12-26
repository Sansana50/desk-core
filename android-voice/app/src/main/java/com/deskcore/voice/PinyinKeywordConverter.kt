package com.deskcore.voice

import android.content.res.AssetManager
import java.io.BufferedReader
import java.io.InputStreamReader

/**
 * 离线中英文唤醒词 -> Sherpa-ONNX wenetspeech KWS 声韵母带调 Token 自动转换器
 * 1) 中文：复用 APK 内已自带的 models/tts/lexicon.txt（6.6 万中文词条）+ models/kws/tokens.txt 精确校验
 * 2) 英文单词（如 Gemini / Hey Gemini / Claude / Jarvis / Kimi / Siri 等）：
 *    自动展开为多组符合美式与中式读音的普通话近音音素变体（全指向原英文 @显示名），
 *    解决中文音素模型把英文词拆成逐字母拼读（如 G-E-M-I-N-I）导致喊不醒的问题！
 * 3) 高级用法：也支持直接输入标准 Sherpa 音素行（含 @）原样透传
 */
class PinyinKeywordConverter(private val assets: AssetManager) {

    data class ConvertResult(
        val keywordsFileContent: String,
        val activeDisplayWords: List<String>,
        val totalRulesCount: Int,
        val warnings: List<String>
    )

    private var validTokens: Set<String>? = null
    private var lexiconMap: Map<String, List<Pair<String, String>>>? = null

    companion object {
        private val TONE_MAP = mapOf(
            'a' to charArrayOf('a', 'ā', 'á', 'ǎ', 'à', 'a'),
            'e' to charArrayOf('e', 'ē', 'é', 'ě', 'è', 'e'),
            'i' to charArrayOf('i', 'ī', 'í', 'ǐ', 'ì', 'i'),
            'o' to charArrayOf('o', 'ō', 'ó', 'ǒ', 'ò', 'o'),
            'u' to charArrayOf('u', 'ū', 'ú', 'ǔ', 'ù', 'u'),
            'ü' to charArrayOf('ü', 'ǖ', 'ǘ', 'ǚ', 'ǜ', 'ü')
        )

        // 常见英文唤醒词的多发音普通话近音映射（兼容美式标准音 + 常见中式读法）
        private val ENGLISH_PHONETIC_PRESETS: Map<String, List<String>> = mapOf(
            "gemini" to listOf(
                "杰米奈", "哲米奈", "洁美奈", "杰米尼", "哲米尼", "阶米奈"
            ),
            "hey" to listOf("黑", "嘿"),
            "hi" to listOf("嗨"),
            "hello" to listOf("哈喽", "哈罗"),
            "ok" to listOf("欧克", "O K"),
            "claude" to listOf("克劳德", "克老德", "可劳德"),
            "jarvis" to listOf("贾维斯", "加维斯", "查维斯"),
            "siri" to listOf("希瑞", "西瑞", "思瑞"),
            "kimi" to listOf("基米", "奇米", "可米"),
            "deepseek" to listOf("迪普西克", "地普斯克"),
            "nova" to listOf("诺瓦", "诺娃"),
            "friday" to listOf("星期五", "弗莱迪", "福莱迪"),
            "alice" to listOf("爱丽丝", "艾丽斯"),
            "echo" to listOf("艾克", "爱扣", "埃克"),
            "alexa" to listOf("阿莱克萨", "艾莱萨"),
            "luna" to listOf("露娜", "卢娜"),
            "miko" to listOf("米可", "咪口"),
            "muse" to listOf("缪斯", "米优斯"),
            "gpt" to listOf("G P T"),
            "chatgpt" to listOf("恰特 G P T", "查特 G P T"),
            "ai" to listOf("A I", "艾爱"),
            "desk" to listOf("代斯克", "戴斯克"),
            "hub" to listOf("哈布", "哈伯"),
            "core" to listOf("科尔", "考尔"),
            "google" to listOf("谷歌", "古哥")
        )

        // 通用未知英文单词的轻量音节近似转写表（按最长前缀匹配，避免拆成单字母拼读）
        private val EN_SYLLABLE_FALLBACK: List<Pair<String, String>> = listOf(
            "tion" to "申", "sion" to "申", "ment" to "门特", "ness" to "尼斯",
            "ing" to "英", "ang" to "昂", "ong" to "翁", "ung" to "昂",
            "igh" to "艾", "eigh" to "艾", "ough" to "欧",
            "ch" to "奇", "sh" to "西", "th" to "思", "ph" to "夫", "wh" to "维",
            "qu" to "库", "ck" to "克", "gh" to "格",
            "ge" to "杰", "gi" to "吉", "ja" to "加", "je" to "杰", "ji" to "吉", "jo" to "乔", "ju" to "朱",
            "mi" to "米", "ma" to "马", "me" to "梅", "mo" to "莫", "mu" to "木",
            "ni" to "尼", "na" to "娜", "ne" to "内", "no" to "诺", "nu" to "努",
            "li" to "丽", "la" to "拉", "le" to "乐", "lo" to "洛", "lu" to "露",
            "ri" to "瑞", "ra" to "拉", "re" to "雷", "ro" to "罗", "ru" to "鲁",
            "si" to "思", "sa" to "萨", "se" to "塞", "so" to "索", "su" to "苏",
            "ti" to "提", "ta" to "塔", "te" to "特", "to" to "托", "tu" to "图",
            "di" to "迪", "da" to "达", "de" to "德", "do" to "多", "du" to "杜",
            "ki" to "基", "ka" to "卡", "ke" to "克", "ko" to "科", "ku" to "库",
            "ca" to "卡", "ce" to "塞", "ci" to "西", "co" to "科", "cu" to "库",
            "ga" to "加", "go" to "哥", "gu" to "古",
            "ba" to "巴", "be" to "贝", "bi" to "比", "bo" to "波", "bu" to "布",
            "pa" to "帕", "pe" to "佩", "pi" to "皮", "po" to "波", "pu" to "普",
            "fa" to "法", "fe" to "菲", "fi" to "菲", "fo" to "福", "fu" to "夫",
            "va" to "瓦", "ve" to "维", "vi" to "维", "vo" to "沃", "vu" to "乌",
            "wa" to "瓦", "we" to "维", "wi" to "威", "wo" to "沃",
            "ha" to "哈", "he" to "黑", "hi" to "嗨", "ho" to "霍", "hu" to "呼",
            "ai" to "艾", "ay" to "艾", "ei" to "艾", "ey" to "艾",
            "ee" to "伊", "ea" to "伊", "oo" to "乌", "ou" to "欧", "ow" to "奥", "au" to "奥", "aw" to "奥",
            "ar" to "阿", "er" to "尔", "ir" to "尔", "or" to "奥", "ur" to "尔",
            "an" to "安", "en" to "恩", "in" to "因", "on" to "翁", "un" to "安",
            "a" to "阿", "e" to "艾", "i" to "伊", "o" to "欧", "u" to "乌", "y" to "伊",
            "b" to "布", "c" to "克", "d" to "德", "f" to "夫", "g" to "格", "h" to "赫",
            "j" to "杰", "k" to "克", "l" to "尔", "m" to "姆", "n" to "恩", "p" to "普",
            "q" to "克", "r" to "尔", "s" to "斯", "t" to "特", "v" to "夫", "w" to "乌",
            "x" to "克斯", "z" to "兹"
        )
    }

    @Synchronized
    private fun ensureLoaded() {
        if (validTokens != null && lexiconMap != null) return

        val tokSet = HashSet<String>(256)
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
        lexiconMap = map
    }

    fun convertUserInput(rawInput: String): ConvertResult {
        ensureLoaded()
        val tokens = validTokens ?: emptySet()
        val lex = lexiconMap ?: emptyMap()

        val rawItems = rawInput
            .split(Regex("[\r\n,，;；/]+"))
            .map { it.trim() }
            .filter { it.isNotEmpty() }

        val lines = LinkedHashSet<String>()
        val displayWords = ArrayList<String>()
        val warnings = ArrayList<String>()

        for (item in rawItems) {
            // 1) 高级用户直接输入标准 Sherpa 格式（含 @）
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

            // 2) 将含英文单词的唤醒词自动展开为多组自然发音候选（如 "Gemini" / "Hey Gemini" / "你好 Gemini"）
            val expandedVariants = expandEnglishWordsToVariants(item)
            var addedForItem = 0
            for (variant in expandedVariants) {
                val tokList = convertMixedPhraseToTokens(variant, tokens, lex)
                if (tokList.size >= 2) {
                    lines.add("${tokList.joinToString(" ")} @$item")
                    addedForItem++
                }
            }

            if (addedForItem > 0) {
                displayWords.add(item)
            } else {
                warnings.add("「$item」过短或无法转音素（建议 2~6 个汉字或常见英文名）")
            }
        }

        return ConvertResult(
            keywordsFileContent = lines.joinToString("\n"),
            activeDisplayWords = displayWords,
            totalRulesCount = lines.size,
            warnings = warnings
        )
    }

    /**
     * 把唤醒词里的连续英文单词展开为多组中文近音候选（上限 8 组防止规则爆炸）
     */
    private fun expandEnglishWordsToVariants(phrase: String): List<String> {
        val segRegex = Regex("[A-Za-z]+|[^A-Za-z]+")
        val segments = segRegex.findAll(phrase).map { it.value }.toList()
        var acc = listOf("")
        for (seg in segments) {
            val isEn = seg.isNotEmpty() && (seg[0] in 'a'..'z' || seg[0] in 'A'..'Z')
            val choices: List<String> = if (!isEn) {
                listOf(seg)
            } else {
                val low = seg.lowercase()
                val preset = ENGLISH_PHONETIC_PRESETS[low]
                when {
                    preset != null -> preset
                    // 2~3 位全大写缩写（如 AI / OK / TV / PC）保留逐字母拼读
                    seg.length <= 3 && seg == seg.uppercase() -> listOf(seg.toCharArray().joinToString(" "))
                    // 其余英文单词按音节近似转中文发音
                    else -> listOf(transliterateEnglishWord(low))
                }
            }
            val next = ArrayList<String>(minOf(8, acc.size * choices.size))
            outer@ for (prefix in acc) {
                for (c in choices) {
                    next.add(prefix + c)
                    if (next.size >= 8) break@outer
                }
            }
            acc = next
        }
        return acc.distinct()
    }

    private fun transliterateEnglishWord(wordLower: String): String {
        val sb = StringBuilder()
        var pos = 0
        while (pos < wordLower.length) {
            var matched = false
            for ((pat, zh) in EN_SYLLABLE_FALLBACK) {
                if (wordLower.startsWith(pat, pos)) {
                    sb.append(zh)
                    pos += pat.length
                    matched = true
                    break
                }
            }
            if (!matched) pos++
        }
        return sb.toString()
    }

    private fun convertMixedPhraseToTokens(
        phrase: String,
        tokens: Set<String>,
        lex: Map<String, List<Pair<String, String>>>
    ): List<String> {
        val outTokens = ArrayList<String>()
        var pos = 0
        while (pos < phrase.length) {
            val ch = phrase[pos]
            if (ch.isWhitespace()) {
                pos++
                continue
            }
            if (ch in 'a'..'z' || ch in 'A'..'Z') {
                val upper = ch.uppercaseChar().toString()
                if (tokens.contains(upper)) outTokens.add(upper)
                pos++
                continue
            }

            var matchedLen = 0
            var matchedPairs: List<Pair<String, String>>? = null
            val maxTry = minOf(4, phrase.length - pos)
            for (len in maxTry downTo 1) {
                val sub = phrase.substring(pos, pos + len)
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
