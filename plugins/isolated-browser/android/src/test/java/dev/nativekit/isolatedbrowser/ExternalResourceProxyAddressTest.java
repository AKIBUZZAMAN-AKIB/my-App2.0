package dev.nativekit.isolatedbrowser;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

/** Plan item 11: the proxy's public-address check (no private, loopback or embedded-private hosts). */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 34)
public final class ExternalResourceProxyAddressTest {
    private static byte[] v4(int a, int b, int c, int d) {
        return new byte[] { (byte) a, (byte) b, (byte) c, (byte) d };
    }

    private static byte[] v6(int... bytes) {
        byte[] raw = new byte[16];
        for (int i = 0; i < bytes.length && i < 16; i++) raw[i] = (byte) bytes[i];
        return raw;
    }

    @Test public void privateIpv4IsRefused() {
        assertFalse(ExternalResourceProxy.isPublicIpv4(v4(10, 0, 0, 1), 0));
        assertFalse(ExternalResourceProxy.isPublicIpv4(v4(127, 0, 0, 1), 0));
        assertFalse(ExternalResourceProxy.isPublicIpv4(v4(192, 168, 1, 1), 0));
        assertFalse(ExternalResourceProxy.isPublicIpv4(v4(172, 16, 0, 1), 0));
        assertFalse(ExternalResourceProxy.isPublicIpv4(v4(169, 254, 1, 1), 0));
        assertFalse(ExternalResourceProxy.isPublicIpv4(v4(100, 64, 0, 1), 0));
        assertFalse(ExternalResourceProxy.isPublicIpv4(v4(0, 0, 0, 0), 0));
        assertFalse(ExternalResourceProxy.isPublicIpv4(v4(224, 0, 0, 1), 0));
    }

    @Test public void publicIpv4IsAllowed() {
        assertTrue(ExternalResourceProxy.isPublicIpv4(v4(8, 8, 8, 8), 0));
        assertTrue(ExternalResourceProxy.isPublicIpv4(v4(1, 1, 1, 1), 0));
        assertTrue(ExternalResourceProxy.isPublicIpv4(v4(172, 32, 0, 1), 0));
    }

    @Test public void ipv6LocalAndEmbeddedPrivateAreRefused() {
        assertFalse(ExternalResourceProxy.isPublicIpv6(v6(0xfd, 0x00)));                       // unique local
        assertFalse(ExternalResourceProxy.isPublicIpv6(v6(0xfe, 0x80)));                       // link-local
        assertFalse(ExternalResourceProxy.isPublicIpv6(v6(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1))); // ::1
        assertFalse(ExternalResourceProxy.isPublicIpv6(v6(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 192, 168, 0, 1))); // ::ffff:192.168.0.1
        assertFalse(ExternalResourceProxy.isPublicIpv6(v6(0x20, 0x02, 10, 0, 0, 1)));         // 6to4 of 10.0.0.1
        assertFalse(ExternalResourceProxy.isPublicIpv6(v6(0x20, 0x01, 0x0d, 0xb8)));           // documentation
    }

    @Test public void publicIpv6IsAllowed() {
        assertTrue(ExternalResourceProxy.isPublicIpv6(v6(0x26, 0x06, 0x47, 0x00)));
        assertTrue(ExternalResourceProxy.isPublicIpv6(v6(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 8, 8, 8, 8))); // ::ffff:8.8.8.8
    }
}
