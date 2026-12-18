using System.Net;
using System.Text;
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
