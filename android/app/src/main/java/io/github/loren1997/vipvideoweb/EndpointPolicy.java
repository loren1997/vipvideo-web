package io.github.loren1997.vipvideoweb;

import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.net.URISyntaxException;
import java.util.Locale;

/** Address validation shared with the small JDK-only fixture check. */
public final class EndpointPolicy {
    private EndpointPolicy() {}
    public interface Probe { boolean healthy(String base); }

    // Optional signed private builds may supply one bare LAN IPv4 address.
    // No scheme, external host, credentials or other application settings.
    static String packagedHome(InputStream source) throws IOException {
        StringBuilder text = new StringBuilder();
        int next;
        while ((next = source.read()) != -1) {
            if (text.length() >= 17) return "";
            text.append((char) next);
        }
        String ip = text.toString();
        if (!ip.matches("[0-9.]{7,15}(?:\\r?\\n)?")) return "";
        try { return tvHome(ip); }
        catch (IllegalArgumentException invalid) { return ""; }
    }

    // On a remote the scheme and port are expensive to type. Only infer them
    // for canonical private IPv4 addresses in the TV's home address field.
    static String tvHome(String value) {
        String input = value == null ? "" : value.trim();
        if (input.matches("(10\\.[0-9]{1,3}|172\\.(1[6-9]|2[0-9]|3[01])|192\\.168)\\.[0-9]{1,3}\\.[0-9]{1,3}(:[0-9]{1,5})?")) {
            for (String part : input.split(":", 2)[0].split("\\.")) {
                if (part.length() > 1 && part.startsWith("0") || Integer.parseInt(part) > 255)
                    throw new IllegalArgumentException("请检查局域网 IP，如 192.168.1.20");
            }
            input = "http://" + input + (input.contains(":") ? "" : ":3000");
        }
        return normalize(input, true);
    }

    public static String normalize(String value, boolean required) {
        String input = value == null ? "" : value.trim();
        if (input.isEmpty()) {
            if (required) throw new IllegalArgumentException("请填写家庭局域网地址");
            return "";
        }
        try {
            URI uri = new URI(input).normalize();
            String scheme = uri.getScheme();
            if (scheme == null || !(scheme.equalsIgnoreCase("http") || scheme.equalsIgnoreCase("https")) ||
                    uri.getHost() == null || uri.getRawAuthority().endsWith(":") || uri.getUserInfo() != null || uri.getQuery() != null || uri.getFragment() != null ||
                    uri.getPort() < -1 || uri.getPort() == 0 || uri.getPort() > 65535) {
                throw new IllegalArgumentException("地址必须是 HTTP/HTTPS 服务器地址，不含用户名、密码、查询参数或片段");
            }
            String path = uri.getRawPath() == null ? "" : uri.getRawPath();
            while (path.endsWith("/")) path = path.substring(0, path.length() - 1);
            return scheme.toLowerCase(Locale.ROOT) + "://" + uri.getRawAuthority() + path;
        } catch (URISyntaxException error) {
            throw new IllegalArgumentException("地址格式无效，例如 http://192.168.1.20:3000");
        }
    }

    public static boolean isHttp(String value) {
        try {
            URI uri = new URI(value);
            return uri.getHost() != null && uri.getUserInfo() == null &&
                    ("http".equalsIgnoreCase(uri.getScheme()) || "https".equalsIgnoreCase(uri.getScheme()));
        } catch (Exception error) { return false; }
    }

    public static boolean sameOrigin(String base, String target) {
        if (!isHttp(base) || !isHttp(target)) return false;
        try {
            URI a = new URI(base), b = new URI(target);
            return a.getScheme().equalsIgnoreCase(b.getScheme()) && a.getHost().equalsIgnoreCase(b.getHost()) && port(a) == port(b);
        } catch (URISyntaxException error) { return false; }
    }

    private static int port(URI uri) { return uri.getPort() == -1 ? ("https".equalsIgnoreCase(uri.getScheme()) ? 443 : 80) : uri.getPort(); }

    // Match only the entry points shipped by older NAS versions. A new NAS
    // keeps control of its own JS/CSS even after the APK has been installed.
    static String bundledAsset(String base, String url, boolean television, boolean oldWebView) {
        if ((!television && !oldWebView) || base.isEmpty() || !url.startsWith(base)) return null;
        switch (url.substring(base.length())) {
            case "/app.js":
            case "/app-legacy.js":
                return "app-legacy.js";
            case "/tv.css":
            case "/tv.css?v=2":
                return "tv.css";
            case "/app-legacy.js?v=3":
            case "/app-legacy.js?v=4":
            case "/app.js?v=4":
            case "/app-legacy.js?v=5":
            case "/app.js?v=5":
                return television ? "app-legacy.js" : null;
            case "/tv.css?v=3":
            case "/tv.css?v=4":
                return television ? "tv.css" : null;
            default:
                return null;
        }
    }

    // Providers can return a URI in data, ClipData, or both. -1 means no ClipData.
    static <T> T singleDocument(T data, int clipCount, T clipUri) {
        if (clipCount == -1) return data;
        if (clipCount != 1 || clipUri == null || data != null && !data.equals(clipUri)) return null;
        return clipUri;
    }

    // Only the two single-file imports exposed in our own top-level page are supported.
    public static boolean acceptsDocument(String kind, String filename, long size) {
        if (filename == null || filename.contains("/") || filename.contains("\\") || size <= 0) return false;
        String lower = filename.toLowerCase(Locale.ROOT);
        if ("config".equals(kind)) return size <= 1024 * 1024 && lower.endsWith(".json");
        return "subtitle".equals(kind) && size <= 2 * 1024 * 1024 &&
                (lower.endsWith(".srt") || lower.endsWith(".vtt") || lower.endsWith(".ass"));
    }

    public static String select(String lan, String external, boolean preferLan, Probe probe) {
        if (preferLan && probe.healthy(lan)) return lan;
        if (!external.isEmpty() && (!preferLan || !external.equals(lan)) && probe.healthy(external)) return external;
        return null;
    }
}

