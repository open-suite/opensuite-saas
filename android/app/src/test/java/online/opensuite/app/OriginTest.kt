package online.opensuite.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class OriginTest {
    @Test fun typedAddresses() {
        for (v in listOf("office.example.com", " https://Office.Example.com/mail?x=1 ", "http://office.example.com", "office.example.com."))
            assertEquals("https://office.example.com", SetupActivity.originOf(v))
        assertEquals("https://office.example.com:8443", SetupActivity.originOf("office.example.com:8443"))
        for (v in listOf("", "office", "me@example.com", "https://a b.com", "javascript:alert(1)", "https://good.com@evil.com"))
            assertNull(v, SetupActivity.originOf(v))
    }

    @Test fun newerVersions() {
        assertTrue(Updater.isNewer("1.10", "1.9"))
        assertFalse(Updater.isNewer("1.0", "1.0"))
        assertFalse(Updater.isNewer("1.0", "1.0.1"))
    }
}
