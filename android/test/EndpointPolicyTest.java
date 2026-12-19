package io.github.loren1997.vipvideoweb;

import java.io.ByteArrayInputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

public final class EndpointPolicyTest {
    public static void main(String[] args) throws Exception {
        check(EndpointPolicy.normalize(" http://192.168.1.20:3000/ ", true).equals("http://192.168.1.20:3000"));
        check(EndpointPolicy.normalize("https://home.example/", false).equals("https://home.example"));
        check(EndpointPolicy.normalize("", false).isEmpty());
        check(EndpointPolicy.normalize("http://[fd00::1]:3000/", true).equals("http://[fd00::1]:3000"));
        check(EndpointPolicy.tvHome(" 192.168.1.20 ").equals("http://192.168.1.20:3000"));
        check(EndpointPolicy.tvHome("10.0.1.3:8080").equals("http://10.0.1.3:8080"));
        check(EndpointPolicy.tvHome("172.16.1.4").equals("http://172.16.1.4:3000"));
        check(EndpointPolicy.tvHome("172.31.0.8").equals("http://172.31.0.8:3000"));
        check(EndpointPolicy.tvHome("https://nas.example/").equals("https://nas.example"));
        check(EndpointPolicy.tvHome("http://192.168.1.20").equals("http://192.168.1.20"));
        for (String end : List.of("", "\n", "\r\n")) {
            for (String ip : List.of("10.0.0.1", "172.20.2.3", "192.168.255.254")) {
                var asset = new ByteArrayInputStream((ip + end).getBytes(StandardCharsets.US_ASCII));
                check(EndpointPolicy.packagedHome(asset).equals("http://" + ip + ":3000"));
            }
        }
        for (String invalid : List.of("", "8.8.8.8", "127.0.0.1", "192.168.1.010", "192.168.1.300",
                "10.0.0.1\n10.0.0.2", "10.0.0.1\0", "10.0.0.1:8080", "https://nas", "1".repeat(256))) {
            var asset = new ByteArrayInputStream(invalid.getBytes(StandardCharsets.US_ASCII));
            check(EndpointPolicy.packagedHome(asset).isEmpty());
        }
        for (String bad : List.of("172.15.0.1", "172.32.0.1", "192.168.1.256", "10.0.01.1",
                "10.0.0.1:0", "10.0.0.1:65536", "10.0.0.1.evil.example", "8.8.8.8", "nas.example", "")) {
            try { EndpointPolicy.tvHome(bad); throw new AssertionError("Invalid shortcut " + bad); }
            catch (IllegalArgumentException expected) {}
        }
        try { EndpointPolicy.normalize("https://example.com:", true); throw new AssertionError("empty port"); }
        catch (IllegalArgumentException expected) {}
        for (String invalid : new String[] { "", "file:///data/app", "content://local/item", "javascript:alert(1)", "ftp://example.com", "https://user:pass@example.com", "https://example.com?password=x", "https://example.com/#fragment", "http://example.com:99999", "http://example.com:0" }) {
            try { EndpointPolicy.normalize(invalid, true); throw new AssertionError("accepted " + invalid); }
            catch (IllegalArgumentException expected) {}
        }
        check(EndpointPolicy.sameOrigin("https://home.example", "https://HOME.example:443/#detail"));
        check(!EndpointPolicy.sameOrigin("https://home.example", "http://home.example"));
        check(!EndpointPolicy.sameOrigin("http://192.168.1.20:3000", "http://192.168.1.20:4000"));
        check(!EndpointPolicy.sameOrigin("https://home.example", "https://other.example"));
        check(!EndpointPolicy.sameOrigin("https://home.example", "content://home.example/path"));
        String baseUrl = "https://home.example";
        for (boolean legacy : new boolean[] { true, false }) {
            for (String script : List.of("/app.js", "/app-legacy.js", "/app-legacy.js?v=3", "/app.js?v=4", "/app-legacy.js?v=4",
                    "/app.js?v=5", "/app-legacy.js?v=5"))
                check("app-legacy.js".equals(EndpointPolicy.bundledAsset(baseUrl, baseUrl + script, true, legacy)));
            for (String style : List.of("/tv.css", "/tv.css?v=2", "/tv.css?v=3", "/tv.css?v=4"))
                check("tv.css".equals(EndpointPolicy.bundledAsset(baseUrl, baseUrl + style, true, legacy)));
            for (String path : List.of("/app.js?v=6", "/app-legacy.js?v=6", "/tv.css?v=5", "/app.js?v=40",
                    "/app.js?v=4&debug=1", "/nested/app.js?v=4", "/api/info", ".evil.example/app.js?v=4", ":9999/tv.css?v=3"))
                check(EndpointPolicy.bundledAsset(baseUrl, baseUrl + path, true, legacy) == null);
            for (String path : List.of("/app-legacy.js?v=3", "/app.js?v=4", "/app-legacy.js?v=4", "/tv.css?v=3",
                    "/app.js?v=5", "/app-legacy.js?v=5", "/tv.css?v=4"))
                check(EndpointPolicy.bundledAsset(baseUrl, baseUrl + path, false, legacy) == null);
        }
        check(EndpointPolicy.bundledAsset("", "/app.js", true, true) == null);
        check(EndpointPolicy.bundledAsset(baseUrl, baseUrl + "/app.js", false, false) == null);
        check("app-legacy.js".equals(EndpointPolicy.bundledAsset(baseUrl, baseUrl + "/app.js", false, true)));
        check("tv.css".equals(EndpointPolicy.bundledAsset(baseUrl, baseUrl + "/tv.css?v=2", false, true)));
        List<String> calls = new ArrayList<>();
        check(EndpointPolicy.select("lan", "external", true, base -> { calls.add(base); return true; }).equals("lan"));
        check(calls.equals(List.of("lan"))); calls.clear();
        check(EndpointPolicy.select("lan", "external", true, base -> { calls.add(base); return base.equals("external"); }).equals("external"));
        check(calls.equals(List.of("lan", "external"))); calls.clear();
        check(EndpointPolicy.select("lan", "external", false, base -> { calls.add(base); return true; }).equals("external"));
        check(calls.equals(List.of("external")));
        check(EndpointPolicy.select("lan", "", true, base -> false) == null);
        calls.clear();
        check(EndpointPolicy.select("same", "same", true, base -> { calls.add(base); return false; }) == null);
        check(calls.equals(List.of("same")));
        check(EndpointPolicy.select("same", "same", false, base -> true).equals("same"));
        String uri = "content://documents/document/A";
        check(uri.equals(EndpointPolicy.singleDocument(uri, -1, null)));
        check(uri.equals(EndpointPolicy.singleDocument(null, 1, uri)));
        check(uri.equals(EndpointPolicy.singleDocument(uri, 1, new String(uri))));
        check(EndpointPolicy.singleDocument(uri, 1, "content://documents/document/B") == null);
        check(EndpointPolicy.singleDocument(uri, 2, uri) == null);
        check(EndpointPolicy.singleDocument(null, 2, uri) == null);
        check(EndpointPolicy.singleDocument(uri, 1, null) == null);
        check(EndpointPolicy.singleDocument(uri, 0, null) == null);
        check(EndpointPolicy.singleDocument(null, -1, null) == null);
        for (String extension : List.of("SRT", "Vtt", "ass")) {
            check(EndpointPolicy.acceptsDocument("subtitle", "影片.zh." + extension, 2 * 1024 * 1024));
        }
        check(EndpointPolicy.acceptsDocument("config", "配置.JSON", 1024 * 1024));
        check(!EndpointPolicy.acceptsDocument("subtitle", "video.srt", 2 * 1024 * 1024 + 1));
        check(!EndpointPolicy.acceptsDocument("config", "cfg.json", 1024 * 1024 + 1));
        check(!EndpointPolicy.acceptsDocument("config", "video.srt", 123));
        check(!EndpointPolicy.acceptsDocument("unknown", "video.srt", 123));
        for (String name : new String[] { null, "dir/a.ass", "..\\a.ass", "a.srt.exe", "config.json", "a.vtt " })
            check(!EndpointPolicy.acceptsDocument("subtitle", name, 5));
        check(!EndpointPolicy.acceptsDocument("subtitle", "video.srt", -1));
        check(!EndpointPolicy.acceptsDocument("config", "cfg.json", 0));
        System.out.println("EndpointPolicy fixtures passed");
    }
    private static void check(boolean value) { if (!value) throw new AssertionError(); }
}
