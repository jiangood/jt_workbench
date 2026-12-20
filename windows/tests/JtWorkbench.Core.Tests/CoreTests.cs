using System.IO;
using System.IO.Compression;
using System.Net;
using System.Text;
using System.Security.Cryptography;
using JtWorkbench.Core;
using Xunit;

namespace JtWorkbench.Core.Tests;

public class PasswordCodecTests
{
    [Fact]
    public void EncodesAsciiPasswordLikeBackend()
    {
        // Python: base64.b64encode(bytes((ord(ch)+i+2)&0xff for i,ch in enumerate("abc")))
        Assert.Equal("Y2Vn", PasswordCodec.Encode("abc"));
    }

    [Fact]
    public void EncodesEmptyPassword()
    {
        Assert.Equal("", PasswordCodec.Encode(""));
    }
}

internal sealed class FakeHandler : HttpMessageHandler
{
    private readonly Func<HttpRequestMessage, HttpResponseMessage> _handler;

    public FakeHandler(Func<HttpRequestMessage, HttpResponseMessage> handler) => _handler = handler;

    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        => Task.FromResult(_handler(request));
}

internal sealed class InlineProgress<T> : IProgress<T>
{
    private readonly Action<T> _handler;

    public InlineProgress(Action<T> handler) => _handler = handler;

    public void Report(T value) => _handler(value);
}

public class LrcParserTests
{
    [Fact]
    public void ParsesTimestampsAndFindsCurrentLine()
    {
        var lines = JtWorkbench.Core.LrcParser.Parse("[ti:测试]\n[00:01.00]第一句\n[00:05.500][00:10.25]第二句\n[01:02.3]第三句\n");
        Assert.Equal(4, lines.Count);
        Assert.Equal(1000, lines[0].TimeMs);
        Assert.Equal("第一句", lines[0].Text);
        Assert.Equal(5500, lines[1].TimeMs);
        Assert.Equal(10250, lines[2].TimeMs);
        Assert.Equal(62300, lines[3].TimeMs);
        Assert.Equal(-1, JtWorkbench.Core.LrcParser.CurrentIndex(lines, 500));
        Assert.Equal(0, JtWorkbench.Core.LrcParser.CurrentIndex(lines, 1000));
        Assert.Equal(2, JtWorkbench.Core.LrcParser.CurrentIndex(lines, 12000));
    }
}

public class JtApiClientTests
{
    [Fact]
    public async Task LoginStoresRememberMeCookieAndLoadsUser()
    {
        string? loginQuery = null;
        string? cookieHeader = null;
        var handler = new FakeHandler(request =>
        {
            if (request.RequestUri!.AbsolutePath.EndsWith("/api/auth/login"))
            {
                loginQuery = request.RequestUri.Query;
                var response = new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent("{\"success\":true,\"code\":200,\"data\":null,\"message\":\"登录成功\"}", Encoding.UTF8, "application/json"),
                };
                response.Headers.TryAddWithoutValidation("Set-Cookie", "JSESSIONID=test-token; Path=/; HttpOnly; Max-Age=15552000");
                return response;
            }
            cookieHeader = request.Headers.TryGetValues("Cookie", out var values) ? string.Join(";", values) : null;
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(
                    "{\"success\":true,\"code\":200,\"data\":{\"loginInfo\":{\"id\":\"u1\",\"name\":\"测试\",\"account\":\"admin\"}}}",
                    Encoding.UTF8, "application/json"),
            };
        });
        var api = new JtApiClient("https://example.test", handler);
        var user = await api.LoginAsync("admin", "abc");
        Assert.Equal("test-token", api.SessionToken);
        Assert.Equal("u1", user.Id);
        Assert.Equal("测试", user.Name);
        Assert.Contains("rememberMe=true", loginQuery);
        Assert.Equal("JSESSIONID=test-token", cookieHeader);
    }

    [Fact]
    public async Task UnauthorizedResponseThrows()
    {
        var handler = new FakeHandler(_ => new HttpResponseMessage(HttpStatusCode.Unauthorized)
        {
            Content = new StringContent("{\"success\":false,\"code\":401,\"message\":\"登录已过期，请重新登录\"}", Encoding.UTF8, "application/json"),
        });
        var api = new JtApiClient("https://example.test", handler) { SessionToken = "expired" };
        await Assert.ThrowsAsync<UnauthorizedException>(() => api.GetLoginInfoAsync());
    }

    [Fact]
    public async Task BusinessErrorSurfaceMessage()
    {
        var handler = new FakeHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent("{\"success\":false,\"code\":10005,\"message\":\"会话数已满\"}", Encoding.UTF8, "application/json"),
        });
        var api = new JtApiClient("https://example.test", handler);
        var ex = await Assert.ThrowsAsync<ApiException>(() => api.GetNotesAsync());
        Assert.Equal("会话数已满", ex.Message);
    }

    [Fact]
    public async Task CoverProxyGoesThroughApiHostWithCookie()
    {
        string? requestUrl = null;
        string? cookieHeader = null;
        var handler = new FakeHandler(request =>
        {
            requestUrl = request.RequestUri!.ToString();
            cookieHeader = request.Headers.TryGetValues("Cookie", out var values) ? string.Join(";", values) : null;
            return new HttpResponseMessage(HttpStatusCode.OK) { Content = new ByteArrayContent(new byte[] { 1, 2, 3 }) };
        });
        var api = new JtApiClient("https://example.test", handler) { SessionToken = "tok" };
        var bytes = await api.GetCoverBytesAsync("https://img1.doubanio.com/view/subject/l/public/s123.jpg");
        Assert.Equal(3, bytes.Length);
        Assert.Contains("/api/book/cover/proxy?url=", requestUrl);
        Assert.Equal("JSESSIONID=tok", cookieHeader);
    }

    [Fact]
    public async Task LatestReleaseUsesWindowsSetupInstaller()
    {
        var handler = new FakeHandler(request =>
        {
            Assert.Contains("/releases/latest", request.RequestUri!.AbsoluteUri);
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(
                    "{\"tag_name\":\"v2.3.1\",\"html_url\":\"https://github.com/jiangood/jt_workbench/releases/tag/v2.3.1\",\"assets\":[" +
                    "{\"name\":\"jt-workbench-2.3.1-windows-x64-setup.exe\",\"browser_download_url\":\"https://github.com/jiangood/jt_workbench/releases/download/v2.3.1/jt-workbench-2.3.1-windows-x64-setup.exe\"}," +
                    "{\"name\":\"jt-workbench-2.3.1.apk\",\"browser_download_url\":\"https://github.com/jiangood/jt_workbench/releases/download/v2.3.1/jt-workbench-2.3.1.apk\"}]}",
                    Encoding.UTF8, "application/json"),
            };
        });
        var release = await new JtApiClient("https://example.test", handler).GetLatestReleaseAsync();
        Assert.Equal("2.3.1", release.Version);
        Assert.Equal("https://github.com/jiangood/jt_workbench/releases/download/v2.3.1/jt-workbench-2.3.1-windows-x64-setup.exe", release.WindowsInstallerUrl);
        Assert.Equal("https://github.com/jiangood/jt_workbench/releases/download/v2.3.1/jt-workbench-2.3.1.apk", release.ApkUrl);
    }

    [Fact]
    public async Task DownloadFileReportsProgressAndWritesContent()
    {
        var payload = new byte[150 * 1024];
        for (var i = 0; i < payload.Length; i++) payload[i] = (byte)(i % 251);
        var handler = new FakeHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new ByteArrayContent(payload),
        });
        var api = new JtApiClient("https://example.test", handler);
        var path = Path.Combine(Path.GetTempPath(), $"jt-workbench-download-{Guid.NewGuid():N}.bin");
        var reports = new List<DownloadProgress>();
        var progress = new InlineProgress<DownloadProgress>(reports.Add);
        try
        {
            await api.DownloadFileAsync("https://github.com/jiangood/jt_workbench/releases/download/v2.3.1/test.exe", path, progress);
            Assert.Equal(payload, await File.ReadAllBytesAsync(path));
            Assert.NotEmpty(reports);
            var last = reports[^1];
            Assert.Equal(payload.Length, last.BytesReceived);
            Assert.Equal(payload.Length, last.TotalBytes);
            Assert.Equal(100, last.Percent);
            Assert.Equal(0, reports[0].BytesReceived);
        }
        finally
        {
            if (File.Exists(path)) File.Delete(path);
        }
    }

    [Fact]
    public void DownloadProgressWithoutTotalHasNoPercent()
    {
        var progress = new DownloadProgress(1024, null);
        Assert.Null(progress.Percent);
        Assert.Null(progress.TotalBytes);
        Assert.Equal(50, new DownloadProgress(512, 1024).Percent);
    }

    [Fact]
    public async Task DownloadFileFailureSurfacesStatus()
    {
        var handler = new FakeHandler(_ => new HttpResponseMessage(HttpStatusCode.NotFound)
        {
            Content = new ByteArrayContent(Array.Empty<byte>()),
        });
        var api = new JtApiClient("https://example.test", handler);
        var path = Path.Combine(Path.GetTempPath(), $"jt-workbench-download-{Guid.NewGuid():N}.bin");
        try
        {
            var ex = await Assert.ThrowsAsync<ApiException>(() => api.DownloadFileAsync("https://example.test/missing.exe", path));
            Assert.Contains("HTTP 404", ex.Message);
            Assert.False(File.Exists(path));
        }
        finally
        {
            if (File.Exists(path)) File.Delete(path);
        }
    }

    [Fact]
    public async Task DownloadBookToFileStreamsAndReadsVersion()
    {
        var payload = new byte[80 * 1024];
        for (var i = 0; i < payload.Length; i++) payload[i] = (byte)(i % 239);
        string? requestPath = null;
        string? cookieHeader = null;
        var handler = new FakeHandler(request =>
        {
            requestPath = request.RequestUri!.AbsolutePath;
            cookieHeader = request.Headers.TryGetValues("Cookie", out var values) ? string.Join(";", values) : null;
            var response = new HttpResponseMessage(HttpStatusCode.OK) { Content = new ByteArrayContent(payload) };
            response.Headers.TryAddWithoutValidation("X-Book-Version", "ver-1");
            return response;
        });
        var api = new JtApiClient("https://example.test", handler) { SessionToken = "tok" };
        var path = Path.Combine(Path.GetTempPath(), $"jt-workbench-book-{Guid.NewGuid():N}.epub");
        var reports = new List<DownloadProgress>();
        try
        {
            var result = await api.DownloadBookToFileAsync("b1", path, new InlineProgress<DownloadProgress>(reports.Add));
            Assert.Equal("/api/book/file/b1", requestPath);
            Assert.Equal("JSESSIONID=tok", cookieHeader);
            Assert.Equal(payload, await File.ReadAllBytesAsync(path));
            Assert.Equal("ver-1", result.Version);
            Assert.Equal(payload.Length, result.Size);
            Assert.NotEmpty(reports);
            Assert.Equal(100, reports[^1].Percent);
        }
        finally
        {
            if (File.Exists(path)) File.Delete(path);
        }
    }

    [Fact]
    public async Task DownloadBookToFileFailureDeletesPartialFile()
    {
        var handler = new FakeHandler(_ => new HttpResponseMessage(HttpStatusCode.NotFound)
        {
            Content = new ByteArrayContent(Array.Empty<byte>()),
        });
        var api = new JtApiClient("https://example.test", handler);
        var path = Path.Combine(Path.GetTempPath(), $"jt-workbench-book-{Guid.NewGuid():N}.epub");
        try
        {
            var ex = await Assert.ThrowsAsync<ApiException>(() => api.DownloadBookToFileAsync("missing", path));
            Assert.Contains("HTTP 404", ex.Message);
            Assert.False(File.Exists(path));
        }
        finally
        {
            if (File.Exists(path)) File.Delete(path);
        }
    }

    [Fact]
    public async Task ExternalCoverDoesNotLeakCookie()
    {
        string? cookieHeader = "unset";
        var handler = new FakeHandler(request =>
        {
            cookieHeader = request.Headers.TryGetValues("Cookie", out var values) ? string.Join(";", values) : null;
            return new HttpResponseMessage(HttpStatusCode.OK) { Content = new ByteArrayContent(new byte[] { 9 }) };
        });
        var api = new JtApiClient("https://example.test", handler) { SessionToken = "tok" };
        var bytes = await api.GetCoverBytesAsync("https://cdn.other.test/cover.jpg");
        Assert.Single(bytes);
        Assert.Null(cookieHeader);
    }

}

public class MusicApiAndCacheTests
{
    [Fact]
    public async Task GetMusicParsesPageAndSendsKeyword()
    {
        string? body = null;
        string? query = null;
        var handler = new FakeHandler(request =>
        {
            query = request.RequestUri!.Query;
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(
                    "{\"success\":true,\"code\":200,\"data\":{\"content\":[{\"id\":\"m1\",\"title\":\"稻香\",\"artist\":\"周杰伦\",\"album\":\"魔杰座\",\"duration\":223,\"format\":\"mp3\",\"filename\":\"周杰伦 - 稻香.mp3\",\"size\":1024,\"version\":\"v1\"}]}}",
                    Encoding.UTF8, "application/json"),
            };
        });
        var api = new JtApiClient("https://example.test", handler);
        var list = await api.GetMusicAsync("周杰伦");
        Assert.Single(list);
        Assert.Equal("稻香", list[0].Title);
        Assert.Equal("周杰伦", list[0].Artist);
        Assert.Equal("魔杰座", list[0].Album);
        Assert.Equal(223, list[0].Duration);
        Assert.Equal("mp3", list[0].Format);
        Assert.Equal("v1", list[0].Version);
        Assert.Contains("page=1", query);
        Assert.Contains("size=200", query);
        Assert.Contains("周杰伦", body);
    }

    [Fact]
    public async Task DownloadMusicToFileStreamsAndReadsVersion()
    {
        var payload = new byte[70 * 1024];
        for (var i = 0; i < payload.Length; i++) payload[i] = (byte)(i % 233);
        string? requestPath = null;
        string? cookieHeader = null;
        var handler = new FakeHandler(request =>
        {
            requestPath = request.RequestUri!.AbsolutePath;
            cookieHeader = request.Headers.TryGetValues("Cookie", out var values) ? string.Join(";", values) : null;
            var response = new HttpResponseMessage(HttpStatusCode.OK) { Content = new ByteArrayContent(payload) };
            response.Headers.TryAddWithoutValidation("X-Music-Version", "mv-1");
            return response;
        });
        var api = new JtApiClient("https://example.test", handler) { SessionToken = "tok" };
        var path = Path.Combine(Path.GetTempPath(), $"jt-workbench-music-{Guid.NewGuid():N}.mp3");
        var reports = new List<DownloadProgress>();
        try
        {
            var result = await api.DownloadMusicToFileAsync("m1", path, new InlineProgress<DownloadProgress>(reports.Add));
            Assert.Equal("/api/music/file/m1", requestPath);
            Assert.Equal("JSESSIONID=tok", cookieHeader);
            Assert.Equal(payload, await File.ReadAllBytesAsync(path));
            Assert.Equal("mv-1", result.Version);
            Assert.Equal(payload.Length, result.Size);
            Assert.NotEmpty(reports);
            Assert.Equal(100, reports[^1].Percent);
        }
        finally
        {
            if (File.Exists(path)) File.Delete(path);
        }
    }

    [Fact]
    public async Task OpenMusicStreamReadsRangesWithAuthAndSeek()
    {
        var full = new byte[5000];
        for (var i = 0; i < full.Length; i++) full[i] = (byte)(i % 251);
        var calls = new List<(string Method, long From, string? Cookie)>();
        var handler = new FakeHandler(request =>
        {
            var path = request.RequestUri!.AbsolutePath;
            if (path != "/api/music/stream/m1") return new HttpResponseMessage(HttpStatusCode.NotFound);
            var cookie = request.Headers.TryGetValues("Cookie", out var values) ? string.Join(";", values) : null;
            if (request.Method == HttpMethod.Head)
            {
                calls.Add(("HEAD", 0, cookie));
                var response = new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new ByteArrayContent(Array.Empty<byte>()),
                };
                response.Content.Headers.ContentLength = full.Length;
                response.Headers.TryAddWithoutValidation("Accept-Ranges", "bytes");
                return response;
            }
            if (request.Method == HttpMethod.Get)
            {
                var range = request.Headers.Range?.Ranges.FirstOrDefault();
                var from = range?.From ?? 0;
                calls.Add(("GET", from, cookie));
                var to = range?.To ?? (full.Length - 1);
                var end = (int)Math.Min(to, full.Length - 1);
                var body = full.Skip((int)from).Take(end - (int)from + 1).ToArray();
                var response = new HttpResponseMessage(HttpStatusCode.PartialContent)
                {
                    Content = new ByteArrayContent(body),
                };
                response.Content.Headers.ContentRange = new System.Net.Http.Headers.ContentRangeHeaderValue(from, end, full.Length);
                return response;
            }
            return new HttpResponseMessage(HttpStatusCode.MethodNotAllowed);
        });
        var api = new JtApiClient("https://example.test", handler) { SessionToken = "tok" };
        using var stream = await api.OpenMusicStreamAsync("m1");
        Assert.Equal(full.Length, stream.Length);
        var first = new byte[100];
        Assert.Equal(100, stream.Read(first, 0, first.Length));
        Assert.Equal(full.Take(100), first);
        Assert.Equal("HEAD", calls[0].Method);
        Assert.Equal("GET", calls[1].Method);
        Assert.Equal("JSESSIONID=tok", calls[1].Cookie);
        Assert.Equal(0, calls[1].From);

        stream.Seek(1000, SeekOrigin.Begin);
        var middle = new byte[80];
        Assert.Equal(80, stream.Read(middle, 0, middle.Length));
        Assert.Equal(full.Skip(1000).Take(80), middle);
        Assert.Equal("GET", calls[^1].Method);
        Assert.Equal(1000, calls[^1].From);

        stream.Position = 0;
        var reset = new byte[32];
        Assert.Equal(32, stream.Read(reset, 0, reset.Length));
        Assert.Equal(full.Take(32), reset);
        Assert.Equal(0, calls[^1].From);
        Assert.Equal("JSESSIONID=tok", calls[^1].Cookie);
    }

    [Fact]
    public async Task DownloadMusicFailureDeletesPartialFile()
    {
        var handler = new FakeHandler(_ => new HttpResponseMessage(HttpStatusCode.NotFound)
        {
            Content = new ByteArrayContent(Array.Empty<byte>()),
        });
        var api = new JtApiClient("https://example.test", handler);
        var path = Path.Combine(Path.GetTempPath(), $"jt-workbench-music-{Guid.NewGuid():N}.mp3");
        try
        {
            var ex = await Assert.ThrowsAsync<ApiException>(() => api.DownloadMusicToFileAsync("missing", path));
            Assert.Contains("HTTP 404", ex.Message);
            Assert.False(File.Exists(path));
        }
        finally
        {
            if (File.Exists(path)) File.Delete(path);
        }
    }

    [Fact]
    public async Task UploadMusicUsesDirectPutAndImports()
    {
        var audio = new byte[] { 1, 2, 3, 4, 5 };
        string? prepareBody = null;
        string? importBody = null;
        byte[]? putBody = null;
        string? putCookie = null;
        var handler = new FakeHandler(request =>
        {
            var path = request.RequestUri!.AbsolutePath;
            if (path.EndsWith("/api/sys-file/direct-upload/prepare"))
            {
                prepareBody = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
                return JsonResponse("{\"success\":true,\"code\":200,\"data\":{\"supported\":true,\"mode\":\"put\",\"objectName\":\"private/202612/song.mp3\",\"uploadUrl\":\"https://s3.test/put/song\",\"headers\":{\"Content-Type\":\"audio/mpeg\"}}}");
            }
            if (request.Method == HttpMethod.Put && request.RequestUri!.Host == "s3.test")
            {
                putBody = request.Content!.ReadAsByteArrayAsync().GetAwaiter().GetResult();
                putCookie = request.Headers.TryGetValues("Cookie", out var values) ? string.Join(";", values) : null;
                var response = new HttpResponseMessage(HttpStatusCode.OK);
                response.Headers.TryAddWithoutValidation("ETag", "\"put-etag\"");
                return response;
            }
            if (path.EndsWith("/api/sys-file/direct-upload/complete"))
            {
                return JsonResponse("{\"success\":true,\"code\":200,\"data\":{\"objectName\":\"private/202612/song.mp3\"}}");
            }
            if (path.EndsWith("/api/music/import"))
            {
                importBody = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
                return JsonResponse("{\"success\":true,\"code\":200,\"data\":{\"id\":\"m1\",\"title\":\"稻香\",\"artist\":\"周杰伦\",\"format\":\"mp3\",\"size\":5,\"version\":\"v1\"}}");
            }
            return JsonResponse("{\"success\":true,\"code\":200,\"data\":null}");
        });
        var api = new JtApiClient("https://example.test", handler) { SessionToken = "tok" };
        var reports = new List<UploadProgress>();
        var music = await api.UploadMusicAsync("周杰伦 - 稻香.mp3", audio, new InlineProgress<UploadProgress>(reports.Add));
        Assert.Equal("m1", music.Id);
        Assert.Equal("v1", music.Version);
        Assert.Equal(audio, putBody);
        Assert.Null(putCookie);
        Assert.Contains("周杰伦 - 稻香.mp3", prepareBody);
        Assert.Contains("\"isPublic\":false", prepareBody);
        Assert.Contains("\"size\":5", prepareBody);
        Assert.Contains("private/202612/song.mp3", importBody);
        Assert.Contains("周杰伦 - 稻香.mp3", importBody);
        Assert.NotEmpty(reports);
        Assert.Equal(100, reports[^1].Percent);
    }

    [Fact]
    public async Task UploadMusicMultipartUploadsPartsAndCompletes()
    {
        var audio = Encoding.UTF8.GetBytes("0123456789");
        var uploadedParts = new Dictionary<int, string>();
        string? completeBody = null;
        var handler = new FakeHandler(request =>
        {
            var path = request.RequestUri!.AbsolutePath;
            if (path.EndsWith("/api/sys-file/direct-upload/prepare"))
            {
                return JsonResponse("{\"success\":true,\"code\":200,\"data\":{\"supported\":true,\"mode\":\"multipart\",\"objectName\":\"private/202612/big.flac\",\"uploadId\":\"up-1\",\"partSize\":4}}");
            }
            if (path.EndsWith("/api/sys-file/direct-upload/multipart/part-url"))
            {
                var body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
                var partNumber = body.Contains("\"partNumber\":2") ? 2 : body.Contains("\"partNumber\":3") ? 3 : 1;
                return JsonResponse($"{{\"success\":true,\"code\":200,\"data\":{{\"partNumber\":{partNumber},\"uploadUrl\":\"https://s3.test/part/{partNumber}\",\"headers\":{{}}}}}}");
            }
            if (request.Method == HttpMethod.Put && request.RequestUri!.Host == "s3.test")
            {
                var part = int.Parse(request.RequestUri.AbsolutePath.Split('/').Last());
                uploadedParts[part] = Encoding.UTF8.GetString(request.Content!.ReadAsByteArrayAsync().GetAwaiter().GetResult());
                var response = new HttpResponseMessage(HttpStatusCode.OK);
                response.Headers.TryAddWithoutValidation("ETag", $"\"etag-{part}\"");
                return response;
            }
            if (path.EndsWith("/api/sys-file/direct-upload/multipart/complete"))
            {
                completeBody = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
                return JsonResponse("{\"success\":true,\"code\":200,\"data\":{\"objectName\":\"private/202612/big.flac\"}}");
            }
            if (path.EndsWith("/api/music/import"))
            {
                return JsonResponse("{\"success\":true,\"code\":200,\"data\":{\"id\":\"m2\",\"title\":\"长曲\",\"format\":\"flac\",\"version\":\"v2\"}}");
            }
            return JsonResponse("{\"success\":true,\"code\":200,\"data\":null}");
        });
        var api = new JtApiClient("https://example.test", handler) { SessionToken = "tok" };
        var reports = new List<UploadProgress>();
        await api.UploadMusicAsync("big.flac", audio, new InlineProgress<UploadProgress>(reports.Add));
        Assert.Equal("0123", uploadedParts[1]);
        Assert.Equal("4567", uploadedParts[2]);
        Assert.Equal("89", uploadedParts[3]);
        Assert.Contains("\"etag\":\"etag-1\"", completeBody);
        Assert.Contains("\"etag\":\"etag-2\"", completeBody);
        Assert.Contains("\"etag\":\"etag-3\"", completeBody);
        Assert.Equal(100, reports[^1].Percent);
    }

    [Fact]
    public async Task UploadMusicFallsBackToProxyWhenDirectUnsupported()
    {
        string? proxyRaw = null;
        string? proxyCookie = null;
        string? importBody = null;
        var handler = new FakeHandler(request =>
        {
            var path = request.RequestUri!.AbsolutePath;
            if (path.EndsWith("/api/sys-file/direct-upload/prepare"))
            {
                return JsonResponse("{\"success\":true,\"code\":200,\"data\":{\"supported\":false}}");
            }
            if (path.EndsWith("/api/sys-file/upload"))
            {
                proxyRaw = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
                proxyCookie = request.Headers.TryGetValues("Cookie", out var values) ? string.Join(";", values) : null;
                return JsonResponse("{\"success\":true,\"code\":200,\"data\":{\"objectName\":\"private/202612/proxy.mp3\"}}");
            }
            if (path.EndsWith("/api/music/import"))
            {
                importBody = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
                return JsonResponse("{\"success\":true,\"code\":200,\"data\":{\"id\":\"m3\",\"title\":\"代理\",\"format\":\"mp3\",\"version\":\"v3\"}}");
            }
            return JsonResponse("{\"success\":true,\"code\":200,\"data\":null}");
        });
        var api = new JtApiClient("https://example.test", handler) { SessionToken = "tok" };
        var reports = new List<UploadProgress>();
        await api.UploadMusicAsync("陈奕迅 - 十年.mp3", Encoding.UTF8.GetBytes("proxy-audio-content"), new InlineProgress<UploadProgress>(reports.Add));
        Assert.Contains("proxy-audio-content", proxyRaw);
        Assert.Contains("name=file", proxyRaw);
        Assert.Contains("isPublic", proxyRaw);
        Assert.Equal("JSESSIONID=tok", proxyCookie);
        Assert.Contains("private/202612/proxy.mp3", importBody);
        Assert.Contains("陈奕迅 - 十年.mp3", importBody);
        Assert.Equal(100, reports[^1].Percent);
    }

    [Fact]
    public async Task DownloadMusicDirectUsesTicketAndResumesPartialFile()
    {
        var full = Encoding.UTF8.GetBytes("abcdef");
        string? ticketCookie = null;
        string? audioUa = null;
        string? audioCookie = null;
        string? rangeHeader = null;
        var handler = new FakeHandler(request =>
        {
            var uri = request.RequestUri!;
            if (uri.AbsolutePath.EndsWith("/api/music/download/ticket"))
            {
                ticketCookie = request.Headers.TryGetValues("Cookie", out var cookies) ? string.Join(";", cookies) : null;
                return JsonResponse("{\"success\":true,\"code\":200,\"data\":{\"supported\":true,\"url\":\"https://baidu.test/download/song\",\"headers\":{\"User-Agent\":\"pan.baidu.com\"},\"version\":\"v-direct\",\"size\":6}}");
            }
            if (uri.Host == "baidu.test")
            {
                audioUa = request.Headers.TryGetValues("User-Agent", out var uas) ? string.Join(";", uas) : null;
                audioCookie = request.Headers.TryGetValues("Cookie", out var c) ? string.Join(";", c) : null;
                rangeHeader = request.Headers.Range?.ToString();
                var response = new HttpResponseMessage(HttpStatusCode.PartialContent)
                {
                    Content = new ByteArrayContent(full.Skip(3).ToArray()),
                };
                response.Content.Headers.ContentRange = new System.Net.Http.Headers.ContentRangeHeaderValue(3, 5, 6);
                return response;
            }
            return JsonResponse("{\"success\":true,\"code\":200,\"data\":null}");
        });
        var api = new JtApiClient("https://example.test", handler) { SessionToken = "tok" };
        var path = Path.Combine(Path.GetTempPath(), $"jt-workbench-music-{Guid.NewGuid():N}.mp3");
        try
        {
            File.WriteAllBytes(path, full.Take(3).ToArray());
            var reports = new List<DownloadProgress>();
            var result = await api.DownloadMusicToFileAsync("m1", path, new InlineProgress<DownloadProgress>(reports.Add));
            Assert.Equal("JSESSIONID=tok", ticketCookie);
            Assert.Equal("pan.baidu.com", audioUa);
            Assert.Null(audioCookie);
            Assert.Equal("bytes=3-", rangeHeader);
            Assert.Equal(full, await File.ReadAllBytesAsync(path));
            Assert.Equal("v-direct", result.Version);
            Assert.Equal(6, result.Size);
            Assert.NotEmpty(reports);
            Assert.Equal(100, reports[^1].Percent);
        }
        finally
        {
            if (File.Exists(path)) File.Delete(path);
        }
    }

    [Fact]
    public async Task UploadMusicDirectBaiduUploadsChunksAndCompletes()
    {
        var audio = Encoding.UTF8.GetBytes("direct-audio");
        var md5 = Convert.ToHexString(MD5.HashData(audio)).ToLowerInvariant();
        string? precreateBody = null;
        string? partUa = null;
        string? completeBody = null;
        var importCalled = false;
        var handler = new FakeHandler(request =>
        {
            var uri = request.RequestUri!;
            var query = uri.Query;
            if (uri.AbsolutePath.EndsWith("/api/music/upload/direct/prepare"))
            {
                return JsonResponse("{\"success\":true,\"code\":200,\"data\":{\"supported\":true,\"uploadId\":\"up-direct\",\"objectName\":\"music/baidu/x/a.mp3\",\"remotePath\":\"/apps/app/music/baidu/x/a.mp3\",\"chunkSize\":4194304,\"accessToken\":\"baidu-tok\",\"expiresAt\":1893456000000}}");
            }
            if (uri.Host == "pan.baidu.com" && query.Contains("method=precreate"))
            {
                precreateBody = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
                return JsonResponse("{\"errno\":0,\"uploadid\":\"baidu-up\",\"block_list\":[0]}");
            }
            if (uri.Host == "d.pcs.baidu.com" && query.Contains("method=locateupload"))
            {
                return JsonResponse("{\"error_code\":0,\"servers\":[{\"server\":\"https://upload.test\"}]}");
            }
            if (uri.Host == "upload.test" && query.Contains("method=upload"))
            {
                partUa = request.Headers.TryGetValues("User-Agent", out var uas) ? string.Join(";", uas) : null;
                return JsonResponse($"{{\"md5\":\"{md5}\"}}");
            }
            if (uri.Host == "pan.baidu.com" && query.Contains("method=create"))
            {
                return JsonResponse("{\"errno\":0}");
            }
            if (uri.AbsolutePath.EndsWith("/api/music/upload/direct/complete"))
            {
                completeBody = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
                return JsonResponse("{\"success\":true,\"code\":200,\"data\":{\"id\":\"m-direct\",\"title\":\"直连\",\"format\":\"mp3\",\"size\":12,\"version\":\"music/baidu/x/a.mp3\"}}");
            }
            if (uri.AbsolutePath.EndsWith("/api/sys-file") || uri.AbsolutePath.Contains("/api/sys-file/") || uri.AbsolutePath.EndsWith("/api/music/import"))
            {
                importCalled = true;
            }
            return JsonResponse("{\"success\":true,\"code\":200,\"data\":null}");
        });
        var api = new JtApiClient("https://example.test", handler) { SessionToken = "tok" };
        var reports = new List<UploadProgress>();
        var music = await api.UploadMusicAsync("直连.mp3", audio, new InlineProgress<UploadProgress>(reports.Add));
        Assert.Equal("m-direct", music.Id);
        Assert.False(importCalled);
        Assert.Contains("path=" + Uri.EscapeDataString("/apps/app/music/baidu/x/a.mp3"), precreateBody);
        Assert.Contains(md5, precreateBody);
        Assert.Equal("pan.baidu.com", partUa);
        Assert.Contains("up-direct", completeBody);
        Assert.NotEmpty(reports);
        Assert.Equal(100, reports[^1].Percent);
    }

    [Fact]
    public async Task AutoMusicLyricsAndMetadataParseResultsAndRequestBody()
    {
        string? lrcBody = null;
        string? metaBody = null;
        var handler = new FakeHandler(request =>
        {
            var uri = request.RequestUri!;
            if (uri.AbsolutePath.EndsWith("/api/music/lrc/auto"))
            {
                lrcBody = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
                return JsonResponse("{\"success\":true,\"code\":200,\"data\":{\"total\":2,\"success\":1,\"skipped\":0,\"failed\":1,\"results\":[{\"id\":\"m1\",\"ok\":true},{\"id\":\"m2\",\"title\":\"七里香\",\"artist\":\"周杰伦\",\"ok\":false,\"message\":\"未找到匹配的歌词\"}],\"item\":{\"id\":\"m1\",\"title\":\"晴天\",\"hasLrc\":true}}}");
            }
            if (uri.AbsolutePath.EndsWith("/api/music/metadata/auto"))
            {
                metaBody = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
                return JsonResponse("{\"success\":true,\"code\":200,\"data\":{\"total\":1,\"success\":1,\"skipped\":0,\"failed\":0,\"results\":[{\"id\":\"m1\",\"ok\":true}],\"item\":{\"id\":\"m1\",\"title\":\"晴天\",\"artist\":\"周杰伦\",\"album\":\"叶惠美\",\"duration\":270,\"hasLrc\":true,\"metaVersion\":\"meta-1\"}}}");
            }
            return JsonResponse("{\"success\":true,\"code\":200,\"data\":null}");
        });
        var api = new JtApiClient("https://example.test", handler) { SessionToken = "tok" };

        var lrc = await api.AutoMusicLyricsAsync("m1", overwrite: true);
        Assert.Equal(2, lrc.Total);
        Assert.Equal(1, lrc.Success);
        Assert.Equal(1, lrc.Failed);
        Assert.Single(lrc.Failures);
        Assert.Contains("七里香", lrc.Failures[0].Title);
        Assert.Equal("未找到匹配的歌词", lrc.Failures[0].Message);
        Assert.True(lrc.UpdatedItem?.HasLrc);
        Assert.Contains("\"id\":\"m1\"", lrcBody);
        Assert.Contains("\"overwrite\":true", lrcBody);

        var meta = await api.AutoMusicMetadataAsync("m1", overwrite: true);
        Assert.Equal(1, meta.Success);
        Assert.Empty(meta.Failures);
        Assert.Equal("叶惠美", meta.UpdatedItem?.Album);
        Assert.Equal(270, meta.UpdatedItem?.Duration);
        Assert.Contains("\"writeLyrics\":true", metaBody);
    }

    private static HttpResponseMessage JsonResponse(string json) => new(HttpStatusCode.OK)
    {
        Content = new StringContent(json, Encoding.UTF8, "application/json"),
    };

    private static string TempMusicDir() => Path.Combine(Path.GetTempPath(), "jt-music-cache-" + Guid.NewGuid().ToString("N"));

    [Fact]
    public void MusicCacheCommitStoresVersionExtensionAndDetectsStale()
    {
        var root = TempMusicDir();
        try
        {
            var store = new MusicCacheStore(root);
            var temp = store.CreateTempPath("music-1");
            File.WriteAllBytes(temp, new byte[] { 1, 2, 3, 4 });
            Assert.False(store.IsCached("music-1"));
            var entry = store.Commit("music-1", temp, "v1", "mp3");
            Assert.True(store.IsCached("music-1"));
            Assert.Equal("v1", entry.Version);
            Assert.Equal("music-1.mp3", entry.FileName);
            Assert.Equal(4, entry.Size);
            Assert.False(File.Exists(temp));
            var path = store.GetAudioPath("music-1");
            Assert.NotNull(path);
            Assert.EndsWith("music-1.mp3", path);
            var cached = store.GetCached("music-1");
            Assert.NotNull(cached);
            Assert.Equal("v1", cached!.Version);
            Assert.False(MusicCacheStore.IsStale(cached, "v1"));
            Assert.True(MusicCacheStore.IsStale(cached, "v2"));
            Assert.False(MusicCacheStore.IsStale(null, "v2"));
        }
        finally
        {
            if (Directory.Exists(root)) Directory.Delete(root, true);
        }
    }

    [Fact]
    public void MusicCacheReplacesExtensionAndRemovesAllFiles()
    {
        var root = TempMusicDir();
        try
        {
            var store = new MusicCacheStore(root);
            var first = store.CreateTempPath("music-2");
            File.WriteAllBytes(first, new byte[] { 1 });
            store.Commit("music-2", first, "v1", "mp3");
            var second = store.CreateTempPath("music-2");
            File.WriteAllBytes(second, new byte[] { 2, 3 });
            var updated = store.Commit("music-2", second, "v2", "flac");
            Assert.Equal("v2", updated.Version);
            Assert.Equal("music-2.flac", updated.FileName);
            Assert.False(File.Exists(Path.Combine(root, "music-2.mp3")));
            Assert.Equal(2, new FileInfo(store.GetAudioPath("music-2")!).Length);

            store.Remove("music-2");
            Assert.False(store.IsCached("music-2"));
            Assert.Null(store.GetCached("music-2"));
            Assert.Empty(Directory.GetFiles(root));
        }
        finally
        {
            if (Directory.Exists(root)) Directory.Delete(root, true);
        }
    }

    [Fact]
    public void MusicCacheRejectsEmptyDownloadAndKeepsExisting()
    {
        var root = TempMusicDir();
        try
        {
            var store = new MusicCacheStore(root);
            var first = store.CreateTempPath("music-3");
            File.WriteAllBytes(first, new byte[] { 9 });
            store.Commit("music-3", first, "v1", "mp3");
            var empty = store.CreateTempPath("music-3");
            Assert.Throws<InvalidDataException>(() => store.Commit("music-3", empty, "v2", "mp3"));
            Assert.True(store.IsCached("music-3"));
            Assert.Equal("v1", store.GetCached("music-3")?.Version);
        }
        finally
        {
            if (Directory.Exists(root)) Directory.Delete(root, true);
        }
    }
}

public class BookCacheStoreTests
{
    private static byte[] BuildEpub()
    {
        using var ms = new MemoryStream();
        using (var zip = new ZipArchive(ms, ZipArchiveMode.Create, true))
        {
            var mimetype = zip.CreateEntry("mimetype");
            using (var writer = new StreamWriter(mimetype.Open(), new UTF8Encoding(false))) writer.Write("application/epub+zip");
            var container = zip.CreateEntry("META-INF/container.xml");
            using (var writer = new StreamWriter(container.Open(), new UTF8Encoding(false))) writer.Write("<container/>");
        }
        return ms.ToArray();
    }

    private static string TempDir() => Path.Combine(Path.GetTempPath(), "jt-book-cache-" + Guid.NewGuid().ToString("N"));

    [Fact]
    public void CommitStoresVersionAndDetectsStale()
    {
        var root = TempDir();
        try
        {
            var store = new BookCacheStore(root);
            var temp = store.CreateTempPath("book-1");
            File.WriteAllBytes(temp, BuildEpub());
            Assert.False(store.IsCached("book-1"));
            var entry = store.Commit("book-1", temp, "v1");
            Assert.True(store.IsCached("book-1"));
            Assert.Equal("v1", entry.Version);
            Assert.True(entry.Size > 0);
            Assert.False(File.Exists(temp));
            var cached = store.GetCached("book-1");
            Assert.NotNull(cached);
            Assert.Equal("v1", cached!.Version);
            Assert.False(BookCacheStore.IsStale(cached, "v1"));
            Assert.True(BookCacheStore.IsStale(cached, "v2"));
            Assert.False(BookCacheStore.IsStale(null, "v2"));
        }
        finally
        {
            if (Directory.Exists(root)) Directory.Delete(root, true);
        }
    }

    [Fact]
    public void InvalidDownloadKeepsExistingCache()
    {
        var root = TempDir();
        try
        {
            var store = new BookCacheStore(root);
            var first = store.CreateTempPath("book-2");
            File.WriteAllBytes(first, BuildEpub());
            store.Commit("book-2", first, "v1");

            var second = store.CreateTempPath("book-2");
            File.WriteAllText(second, "not an epub");
            Assert.Throws<InvalidDataException>(() => store.Commit("book-2", second, "v2"));
            Assert.True(File.Exists(second));
            Assert.True(store.IsCached("book-2"));
            Assert.Equal("v1", store.GetCached("book-2")?.Version);
        }
        finally
        {
            if (Directory.Exists(root)) Directory.Delete(root, true);
        }
    }

    [Fact]
    public void CommitsPdfValidatesHeaderAndPath()
    {
        var root = TempDir();
        try
        {
            var store = new BookCacheStore(root);
            var temp = store.CreateTempPath("book-pdf");
            File.WriteAllBytes(temp, Encoding.ASCII.GetBytes("%PDF-1.4\n1 0 obj\n%%EOF\n"));
            var entry = store.Commit("book-pdf", temp, "v1", "pdf");
            Assert.True(store.IsCached("book-pdf"));
            Assert.Equal("v1", entry.Version);
            Assert.True(File.Exists(store.GetPdfPath("book-pdf")));
            Assert.Equal(store.GetPdfPath("book-pdf"), store.GetExistingPath("book-pdf"));
            Assert.False(File.Exists(store.GetEpubPath("book-pdf")));

            var bad = store.CreateTempPath("book-pdf");
            File.WriteAllText(bad, "not a pdf");
            Assert.Throws<InvalidDataException>(() => store.Commit("book-pdf", bad, "v2", "pdf"));
            Assert.Equal("v1", store.GetCached("book-pdf")?.Version);
            store.Remove("book-pdf");
            Assert.False(store.IsCached("book-pdf"));
        }
        finally
        {
            if (Directory.Exists(root)) Directory.Delete(root, true);
        }
    }

    [Fact]
    public void ReplacesVersionAndRemovesAllFiles()
    {
        var root = TempDir();
        try
        {
            var store = new BookCacheStore(root);
            var first = store.CreateTempPath("book-3");
            File.WriteAllBytes(first, BuildEpub());
            store.Commit("book-3", first, "v1");
            var second = store.CreateTempPath("book-3");
            File.WriteAllBytes(second, BuildEpub());
            var updated = store.Commit("book-3", second, "v2");
            Assert.Equal("v2", updated.Version);
            Assert.Equal("v2", store.GetCached("book-3")?.Version);

            var images = store.GetImageDir("book-3");
            Directory.CreateDirectory(images);
            File.WriteAllText(Path.Combine(images, "a.txt"), "x");
            store.Remove("book-3");
            Assert.False(store.IsCached("book-3"));
            Assert.Null(store.GetCached("book-3"));
            Assert.False(Directory.Exists(images));
        }
        finally
        {
            if (Directory.Exists(root)) Directory.Delete(root, true);
        }
    }
}
