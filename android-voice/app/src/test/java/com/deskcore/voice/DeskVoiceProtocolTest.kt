package com.deskcore.voice

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class DeskVoiceProtocolTest {

    @Test
    fun wakeUiCommandMatchesWakeAndWakeStandbyOnly() {
        assertTrue(DeskVoiceProtocol.isWakeUiCommand("wake"))
        assertTrue(DeskVoiceProtocol.isWakeUiCommand("wake-standby"))
        assertTrue(DeskVoiceProtocol.isWakeUiCommand("  WAKE-STANDBY "))
        assertFalse(DeskVoiceProtocol.isWakeUiCommand("enter-standby"))
        assertFalse(DeskVoiceProtocol.isWakeUiCommand("start-pomo"))
        assertFalse(DeskVoiceProtocol.isWakeUiCommand(null))
    }

    @Test
    fun askSettledOnlyInterruptsExactActiveAsk() {
        assertTrue(DeskVoiceProtocol.shouldInterruptActiveAsk("ask-100", "ask-100"))
        assertFalse(DeskVoiceProtocol.shouldInterruptActiveAsk("ask-101", "ask-100"))
        assertFalse(DeskVoiceProtocol.shouldInterruptActiveAsk(null, "ask-100"))
        assertFalse(DeskVoiceProtocol.shouldInterruptActiveAsk("ask-100", ""))
    }

    @Test
    fun cosineSimilarityHandlesIdentityOrthogonalAndMismatch() {
        val v1 = floatArrayOf(1f, 0f, 0f)
        val v2 = floatArrayOf(0f, 1f, 0f)
        assertEquals(1f, DeskVoiceProtocol.cosineSimilarity(v1, v1), 1e-5f)
        assertEquals(0f, DeskVoiceProtocol.cosineSimilarity(v1, v2), 1e-5f)
        assertEquals(0f, DeskVoiceProtocol.cosineSimilarity(v1, floatArrayOf(1f)), 1e-5f)
        assertEquals(0f, DeskVoiceProtocol.cosineSimilarity(floatArrayOf(), floatArrayOf()), 1e-5f)
    }

    @Test
    fun splitSentencesForTtsMatchesShortAndMultiSentenceRules() {
        assertEquals(listOf("好的，已开启灯。"), DeskVoiceProtocol.splitSentencesForTts("好的，已开启灯。"))
        val multi = DeskVoiceProtocol.splitSentencesForTts("今天上海天气晴朗，最高气温二十四度。下午微风很舒服，记得多喝水哦！")
        assertTrue(multi.size >= 2)
        assertTrue(multi.first().endsWith("。"))
        assertTrue(multi.joinToString("").contains("记得多喝水哦！"))
    }

    @Test
    fun voiceprintMatchResultPayloadEmitsExplicitIsOwnerContract() {
        val owner = VoiceprintStore.MatchResult("主人", "owner", 0.91f, verified = true, enrolledCount = 2)
        val member = VoiceprintStore.MatchResult("家人", "member", 0.88f, verified = true, enrolledCount = 2)
        val unverified = VoiceprintStore.MatchResult("主人", "owner", 0.42f, verified = false, enrolledCount = 2)

        assertTrue(owner.isOwner)
        assertEquals(true, owner.toPayloadMap()["isOwner"])
        assertEquals("owner", owner.toPayloadMap()["role"])
        assertEquals(2, owner.toPayloadMap()["enrolledCount"])

        assertFalse(member.isOwner)
        assertEquals(false, member.toPayloadMap()["isOwner"])

        assertFalse(unverified.isOwner)
        assertEquals(false, unverified.toPayloadMap()["isOwner"])
    }
}
