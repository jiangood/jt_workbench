package com.jt.workbench.modules.android.service;

import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.json.JsonMapper;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.time.Duration;
import java.util.Locale;

/**
 * Android 客户端版本检查与 APK 下载代理。
 *
 * <p>App 只访问本站的 /admin/public/android/**，由服务端查询 GitHub Releases 并代理下载 APK，
 * 避免手机网络直接访问 GitHub；同时缓存最新版本信息与 APK，减少 GitHub 请求。</p>
 */
@Service
public class AndroidUpdateService {

    private static final Logger log = LoggerFactory.getLogger(AndroidUpdateService.class);
    private static final String USER_AGENT = "jt-workbench-android-updater";
    private static final long CACHE_MS = 5 * 60 * 1000L;

    private static final HttpClient CLIENT = HttpClient.newBuilder()
            .followRedirects(HttpClient.Redirect.NORMAL)
            .connectTimeout(Duration.ofSeconds(10))
            .build();

    private static final ObjectMapper MAPPER = JsonMapper.builder().build();

    @Value("${workbench.android.repo:jiangood/jt_workbench}")
    private String repo;

    @Value("${workbench.android.github-api:https://api.github.com}")
    private String githubApi;

    @Value("${workbench.android.cache-dir:}")
    private String cacheDir;

    private final Object lock = new Object();
    private volatile ReleaseInfo cached;
    private volatile long cachedAt;

    /** 最新可安装版本；没有可用 Release 时返回 null */
    public ReleaseInfo latest() {
        ReleaseInfo current = cached;
        if (current != null && System.currentTimeMillis() - cachedAt < CACHE_MS) {
            return current;
        }
        synchronized (lock) {
            current = cached;
            if (current != null && System.currentTimeMillis() - cachedAt < CACHE_MS) {
                return current;
            }
            try {
                ReleaseInfo fetched = fetchLatest();
                if (fetched != null) {
                    cached = fetched;
                    cachedAt = System.currentTimeMillis();
                    return fetched;
                }
            } catch (Exception e) {
                log.warn("检查 Android 更新失败：{}", e.getMessage());
            }
            return cached;
        }
    }

    /** 代理下载 APK；带本地缓存时落盘，避免重复回源 */
    public void copyApk(ReleaseInfo info, OutputStream out) throws IOException, InterruptedException {
        if (info == null || info.downloadUrl() == null || info.downloadUrl().isBlank()) {
            throw new IOException("没有可下载的 APK");
        }
        Path cache = cachePath(info);
        if (cache != null && Files.isRegularFile(cache)) {
            long size = Files.size(cache);
            if (info.size() <= 0 || size == info.size()) {
                try (InputStream in = Files.newInputStream(cache)) {
                    in.transferTo(out);
                }
                return;
            }
        }

        HttpRequest request = HttpRequest.newBuilder(URI.create(info.downloadUrl()))
                .timeout(Duration.ofMinutes(5))
                .header("User-Agent", USER_AGENT)
                .header("Accept", "application/octet-stream")
                .GET()
                .build();
        HttpResponse<InputStream> response = CLIENT.send(request, HttpResponse.BodyHandlers.ofInputStream());
        if (response.statusCode() < 200 || response.statusCode() >= 300) {
            try (InputStream ignored = response.body()) {
                // 关闭连接
            }
            throw new IOException("下载 APK 失败：HTTP " + response.statusCode());
        }

        Path tmp = null;
        OutputStream fileOut = null;
        try (InputStream in = response.body()) {
            if (cache != null) {
                try {
                    Files.createDirectories(cache.getParent());
                    tmp = Files.createTempFile(cache.getParent(), info.name(), ".part");
                    fileOut = Files.newOutputStream(tmp);
                } catch (Exception e) {
                    log.warn("创建 APK 缓存失败：{}", e.getMessage());
                    tmp = null;
                    fileOut = null;
                }
            }
            byte[] buffer = new byte[64 * 1024];
            int read;
            while ((read = in.read(buffer)) != -1) {
                out.write(buffer, 0, read);
                if (fileOut != null) {
                    fileOut.write(buffer, 0, read);
                }
            }
            if (fileOut != null) {
                fileOut.close();
                fileOut = null;
            }
        } finally {
            if (fileOut != null) {
                try {
                    fileOut.close();
                } catch (Exception ignored) {
                }
            }
        }
        if (tmp != null) {
            try {
                Files.move(tmp, cache, StandardCopyOption.REPLACE_EXISTING);
            } catch (Exception e) {
                log.warn("保存 APK 缓存失败：{}", e.getMessage());
                try {
                    Files.deleteIfExists(tmp);
                } catch (Exception ignored) {
                }
            }
        }
    }

    private ReleaseInfo fetchLatest() throws IOException, InterruptedException {
        String base = githubApi == null ? "" : githubApi.trim().replaceAll("/+$", "");
        String url = base + "/repos/" + repo + "/releases?per_page=10";
        HttpRequest request = HttpRequest.newBuilder(URI.create(url))
                .timeout(Duration.ofSeconds(15))
                .header("User-Agent", USER_AGENT)
                .header("Accept", "application/vnd.github+json")
                .GET()
                .build();
        HttpResponse<String> response = CLIENT.send(request, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
        if (response.statusCode() != 200) {
            throw new IOException("GitHub API HTTP " + response.statusCode());
        }
        JsonNode releases = MAPPER.readTree(new java.io.StringReader(response.body()));
        if (releases == null || !releases.isArray()) {
            return null;
        }
        for (JsonNode release : releases) {
            if (release.path("draft").asBoolean(false) || release.path("prerelease").asBoolean(false)) {
                continue;
            }
            JsonNode apk = null;
            for (JsonNode asset : release.path("assets")) {
                String name = asset.path("name").asText("");
                if (name.toLowerCase(Locale.ROOT).endsWith(".apk")) {
                    apk = asset;
                    break;
                }
            }
            if (apk == null) {
                // android.yml 可能还在给最新 Release 附加 APK，先回退到上一个完整版本
                continue;
            }
            String tag = release.path("tag_name").asText("").trim();
            String version = tag.startsWith("v") || tag.startsWith("V") ? tag.substring(1) : tag;
            if (version.isBlank()) {
                continue;
            }
            String digest = apk.path("digest").asText("").trim();
            if (digest.toLowerCase(Locale.ROOT).startsWith("sha256:")) {
                digest = digest.substring("sha256:".length());
            }
            return new ReleaseInfo(
                    version,
                    tag,
                    apk.path("name").asText("jt-workbench-" + version + ".apk"),
                    apk.path("browser_download_url").asText(""),
                    apk.path("size").asLong(0),
                    digest,
                    release.path("body").asText(""),
                    release.path("html_url").asText(""),
                    release.path("published_at").asText("")
            );
        }
        return null;
    }

    private Path cachePath(ReleaseInfo info) {
        if (cacheDir == null || cacheDir.isBlank()) {
            return null;
        }
        String name = info.name() == null ? "jt-workbench.apk" : info.name();
        name = name.replaceAll("[^A-Za-z0-9._-]", "_");
        return Path.of(cacheDir.trim(), name);
    }

    public record ReleaseInfo(
            String version,
            String tag,
            String name,
            String downloadUrl,
            long size,
            String sha256,
            String notes,
            String releaseUrl,
            String publishedAt
    ) {
    }
}
