package com.jt.workbench.modules.android.controller;

import com.jt.workbench.modules.android.service.AndroidUpdateService;
import com.jt.workbench.modules.android.service.AndroidUpdateService.ReleaseInfo;
import io.github.jiangood.openadmin.util.dto.AjaxResult;
import jakarta.servlet.http.HttpServletResponse;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.http.ContentDisposition;
import org.springframework.http.HttpHeaders;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Android 客户端更新接口（公开，不需要登录）。
 *
 * <p>App 启动时调用 latest 检查版本，用户确认后从 download 下载 APK；
 * 服务端代理 GitHub Release，手机只访问本站域名。</p>
 */
@RestController
@RequestMapping("admin/public/android")
public class AndroidUpdateController {

    private static final Logger log = LoggerFactory.getLogger(AndroidUpdateController.class);

    private final AndroidUpdateService service;

    public AndroidUpdateController(AndroidUpdateService service) {
        this.service = service;
    }

    @GetMapping("latest")
    public AjaxResult latest() {
        ReleaseInfo info = service.latest();
        if (info == null) {
            return AjaxResult.err("暂时没有可用的 Android 版本");
        }
        Map<String, Object> data = new LinkedHashMap<>();
        data.put("version", info.version());
        data.put("tag", info.tag());
        data.put("name", info.name());
        data.put("size", info.size());
        data.put("sha256", info.sha256());
        data.put("notes", info.notes());
        data.put("releaseUrl", info.releaseUrl());
        data.put("publishedAt", info.publishedAt());
        data.put("downloadUrl", "/admin/public/android/download");
        return new AjaxResult().data(data);
    }

    /**
     * 直接写 servlet 输出流（不走 StreamingResponseBody），
     * 避免 GitHub 回源较慢时触发 Spring MVC 的异步请求超时。
     */
    @GetMapping("download")
    public void download(HttpServletResponse response) throws IOException {
        ReleaseInfo info = service.latest();
        if (info == null) {
            response.sendError(HttpServletResponse.SC_NOT_FOUND, "暂时没有可用的 Android 版本");
            return;
        }
        String filename = info.name() == null || info.name().isBlank()
                ? "jt-workbench.apk" : info.name();
        response.setContentType("application/vnd.android.package-archive");
        response.setHeader(HttpHeaders.CONTENT_DISPOSITION,
                ContentDisposition.attachment().filename(filename, StandardCharsets.UTF_8).build().toString());
        response.setHeader(HttpHeaders.CACHE_CONTROL, "public, max-age=300");
        if (info.size() > 0) {
            response.setContentLengthLong(info.size());
        }
        try {
            service.copyApk(info, response.getOutputStream());
            response.flushBuffer();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            if (!response.isCommitted()) {
                response.sendError(HttpServletResponse.SC_BAD_GATEWAY, "下载 APK 被中断");
            }
        } catch (IOException e) {
            log.warn("代理下载 Android APK 失败：{}", e.getMessage());
            if (!response.isCommitted()) {
                response.sendError(HttpServletResponse.SC_BAD_GATEWAY, "下载 APK 失败");
            }
        }
    }
}
