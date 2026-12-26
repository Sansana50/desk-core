package com.deskcore.voice

import android.content.res.AssetManager
import java.io.BufferedReader
import java.io.InputStreamReader

/**
 * 离线中文唤醒词 -> Sherpa-ONNX KWS 声韵母带调 Token 自动转换器
 * 复用 APK 内已自带的 models/tts/lexicon.txt（6.6 万中文词条）与 models/kws/tokens.txt（227 个精确音素校验）
 * 支持：
 *   1) 直接输入中文唤醒词（如 "小七小七"、"你好小桌"、"贾维斯"），多条用换行或逗号分隔
 *   2) 高级用户也可直接输入标准 Sherpa 格式（如 "x iǎo q ī @小七"）原样透传
 */
class PinyinKeywordConverter(private val assets: AssetManager) {

    data class ConvertResult(
        val keywordsFileContent: String,
        val activeDisplayWords: List<String>,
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

        // 从已打包的 tts/lexicon.txt 加载单字与常见 2~4 字词的精确声韵母（处理多音字如“你好/小七/乐/行”）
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

        val lines = ArrayList<String>()
        val displayWords = ArrayList<String>()
        val warnings = ArrayList<String>()

        for (item in rawItems) {
            // 若用户直接输入了标准 Sherpa 格式（含 @），校验非空后原样保留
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

            // 自动把中文与英文字母转换为 Sherpa KWS 声韵母 token 序列
            val outTokens = ArrayList<String>()
            var pos = 0
            var failedChars = 0
            while (pos < item.length) {
                val ch = item[pos]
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

                // 最长词优先匹配（4 -> 1 字），自动正确处理常见多音词
                var matchedLen = 0
                var matchedPairs: List<Pair<String, String>>? = null
                val maxTry = minOf(4, item.length - pos)
                for (len in maxTry downTo 1) {
                    val sub = item.substring(pos, pos + len)
                    val hit = lex[sub]
                    if (hit != null) {
                        matchedLen = len
                        matchedPairs = hit
                        break
                    }
                }

                if (matchedPairs != null && matchedLen > 0) {
                    for ((initRaw, finRaw) in matchedPairs) {
                        val converted = convertSyllable(initRaw, finRaw, tokens)
                        if (converted.isEmpty()) failedChars++ else outTokens.addAll(converted)
                    }
                    pos += matchedLen
                } else {
                    failedChars++
                    pos++
                }
            }

            if (outTokens.size >= 2) {
                lines.add("${outTokens.joinToString(" ")} @$item")
                displayWords.add(item)
                if (failedChars > 0) {
                    warnings.add("「$item」含 $failedChars 个未识别字符已忽略")
                }
            } else {
                warnings.add("「$item」过短或无法转拼音（建议 2~6 个汉字）")
            }
        }

        return ConvertResult(
            keywordsFileContent = lines.joinToString("\n"),
            activeDisplayWords = displayWords,
            warnings = warnings
        )
    }

    private fun convertSyllable(initRaw: String, finRaw: String, valid: Set<String>): List<String> {
        val lastCh = finRaw.lastOrNull()
        val tone = if (lastCh != null && lastCh in '1'..'5') (lastCh - '0') else 5
        val baseFin = if (lastCh != null && lastCh in '1'..'5') finRaw.dropLast(1) else finRaw

        var initial = ""
        var finalNoTone = baseFin

        if (initRaw == "^") {
            // 零声母按标准汉语拼音与 wenetspeech tokens.txt 规则拆分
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
            else -> {
                // 少数冷门轻声/变调词表缺某一声调时，兜底回退到存在的声调
                (1..4).map { applyToneMark(finalNoTone, it) }.firstOrNull { valid.contains(it) }
            }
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
