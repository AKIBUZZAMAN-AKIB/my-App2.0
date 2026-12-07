package dev.nativekit.isolatedbrowser;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

/** Plan item 11: a GATT callback answers only the queued op of its own kind and target. */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 34)
public final class WebBluetoothQueueTest {
    @Test public void sameKindAndTargetAnswers() {
        Object target = new Object();
        assertTrue(WebBluetooth.answers(WebBluetooth.OpKind.READ, target, WebBluetooth.OpKind.READ, target));
        assertTrue(WebBluetooth.answers(WebBluetooth.OpKind.MTU, null, WebBluetooth.OpKind.MTU, null));
    }

    @Test public void otherKindNeverAnswers() {
        Object target = new Object();
        assertFalse(WebBluetooth.answers(WebBluetooth.OpKind.READ, target, WebBluetooth.OpKind.WRITE, target));
        assertFalse(WebBluetooth.answers(WebBluetooth.OpKind.WRITE, target, WebBluetooth.OpKind.MTU, null));
        assertFalse(WebBluetooth.answers(WebBluetooth.OpKind.MTU, null, WebBluetooth.OpKind.READ, target));
    }

    @Test public void otherTargetNeverAnswers() {
        assertFalse(WebBluetooth.answers(WebBluetooth.OpKind.READ, "a", WebBluetooth.OpKind.READ, "b"));
        assertFalse(WebBluetooth.answers(WebBluetooth.OpKind.DESCRIPTOR_WRITE, "a", WebBluetooth.OpKind.DESCRIPTOR_WRITE, "b"));
    }
}
