package dev.nativekit.isolatedbrowser;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import org.json.JSONObject;

/**
 * Parity harness for tests/mini-app-keyed-policy.test.ts. Reads one tab-separated command
 * per line on stdin and prints one result line, so the TypeScript reference and the native
 * Android policy code are checked against the same vectors.
 *
 *   classify  <appId>  <requestJson>                 -> KIND|policyMethod|capability
 *   cap       <key>                                  -> capability or -
 *   effective <recordJson>  <method>  <capability>   -> allow|ask|block
 */
public final class MiniAppPolicyParity {
    public static void main(String[] args) throws Exception {
        BufferedReader in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
        String line;
        while ((line = in.readLine()) != null) {
            if (line.isEmpty()) continue;
            String[] p = line.split("\t", -1);
            switch (p[0]) {
                case "classify": {
                    MiniAppPolicyGate.Classified c = MiniAppPolicyGate.classify(p[2], p[1]);
                    System.out.println(c.kind + "|" + c.policyMethod + "|" + c.capability);
                    break;
                }
                case "cap": {
                    String cap = MiniAppPolicyStore.capabilityForPolicyMethod(p[1]);
                    System.out.println(cap == null ? "-" : cap);
                    break;
                }
                case "effective": {
                    System.out.println(MiniAppPolicyStore.effectiveIgnoringEnabled(new JSONObject(p[1]), p[2], p[3]));
                    break;
                }
                default:
                    System.out.println("?");
            }
        }
    }
}
