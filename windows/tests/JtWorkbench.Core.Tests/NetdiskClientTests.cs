using System.Net;
using System.Net.Http;
using System.Text;
using JtWorkbench.Core;
using Newtonsoft.Json.Linq;
using Xunit;

namespace JtWorkbench.Core.Tests;

public class NetdiskClientTests
{
    [Fact]
    public async Task ListsStatsAndMutatesNetdiskEntries()
    {
        var requests = new List<(string Method, string Url, string? Body)>();
        var handler = new FakeHandler(request =>
        {
            var body = request.Content?.ReadAsStringAsync().GetAwaiter().GetResult();
            requests.Add((request.Method.Method, request.RequestUri!.PathAndQuery, body));
            var path = request.RequestUri.AbsolutePath;
            if (path.EndsWith("/api/netdisk/list"))
            {
                return Json("{\"success\":true,\"code\":200,\"data\":[{\"path\":\"音乐\",\"name\":\"音乐\",\"isDir\":true,\"size\":0,\"mtime\":1700000000000},{\"path\":\"说明.txt\",\"name\":\"说明.txt\",\"isDir\":false,\"size\":12,\"mtime\":1700000000000,\"updateTime\":\"2026-12-18 10:00:00\"}]}");
            }
            if (path.EndsWith("/api/netdisk/stat"))
            {
                if (request.RequestUri.Query.Contains("missing"))
                {
                    return Json("{\"success\":true,\"code\":200,\"data\":null}");
                }
                return Json("{\"success\":true,\"code\":200,\"data\":{\"path\":\"说明.txt\",\"name\":\"说明.txt\",\"isDir\":false,\"size\":12}}");
            }
            if (path.EndsWith("/api/netdisk/mkdir"))
            {
                return Json("{\"success\":true,\"code\":200,\"data\":{\"path\":\"新目录\",\"name\":\"新目录\",\"isDir\":true,\"size\":0}}");
            }
            if (path.EndsWith("/api/netdisk/rename"))
            {
                return Json("{\"success\":true,\"code\":200,\"data\":{\"path\":\"新名称.txt\",\"name\":\"新名称.txt\",\"isDir\":false,\"size\":12}}");
            }
            if (path.EndsWith("/api/netdisk/delete"))
            {
                return Json("{\"success\":true,\"code\":200,\"data\":{\"deleted\":1}}");
            }
            return Json("{\"success\":false,\"code\":404,\"message\":\"not found\"}");
        });
        var api = new JtApiClient("https://example.test", handler) { SessionToken = "token" };
        var items = await api.GetNetdiskListAsync("文档");
        Assert.Equal(2, items.Count);
        Assert.True(items[0].IsDir);
        Assert.Equal("说明.txt", items[1].Name);
        Assert.Equal(12, items[1].Size);
        Assert.Equal("文档", Uri.UnescapeDataString(requests[0].Url.Split("dir=")[1]));

        var stat = await api.GetNetdiskStatAsync("说明.txt");
        Assert.NotNull(stat);
        Assert.Equal("说明.txt", stat!.Name);
        Assert.Null(await api.GetNetdiskStatAsync("missing"));

        var created = await api.CreateNetdiskFolderAsync("文档", "新目录");
        Assert.Equal("新目录", created.Name);
        var renamed = await api.RenameNetdiskAsync("文档/说明.txt", "新名称.txt");
        Assert.Equal("新名称.txt", renamed.Name);
        var deleted = await api.DeleteNetdiskAsync(new[] { "文档/新名称.txt" });
        Assert.Equal(1, deleted);

        var mkdirBody = JObject.Parse(requests.First(r => r.Url.EndsWith("/api/netdisk/mkdir")).Body!);
        Assert.Equal("文档", mkdirBody.Value<string>("dir"));
        Assert.Equal("新目录", mkdirBody.Value<string>("name"));
        var deleteBody = JObject.Parse(requests.First(r => r.Url.EndsWith("/api/netdisk/delete")).Body!);
        Assert.Equal("文档/新名称.txt", deleteBody["paths"]![0]!.Value<string>());
    }

    [Fact]
    public async Task UploadsChunksAndDownloadsToFile()
    {
        var chunkBodies = new List<string>();
        string? prepareBody = null;
        string? completeBody = null;
        var payload = Encoding.UTF8.GetBytes("0123456789");
        var handler = new FakeHandler(request =>
        {
            var path = request.RequestUri!.AbsolutePath;
            if (path.EndsWith("/api/netdisk/upload/prepare"))
            {
                prepareBody = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
                return Json("{\"success\":true,\"code\":200,\"data\":{\"uploadId\":\"up-1\",\"chunkSize\":4,\"totalChunks\":3,\"filename\":\"大文件.bin\",\"path\":\"文档/大文件.bin\"}}");
            }
            if (path.EndsWith("/api/netdisk/upload/chunk"))
            {
                var body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
                chunkBodies.Add(body);
                return Json("{\"success\":true,\"code\":200,\"data\":{\"received\":0}}");
            }
            if (path.EndsWith("/api/netdisk/upload/complete"))
            {
                completeBody = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
                return Json("{\"success\":true,\"code\":200,\"data\":{\"path\":\"文档/大文件.bin\",\"name\":\"大文件.bin\",\"isDir\":false,\"size\":10}}");
            }
            if (path.EndsWith("/api/netdisk/download"))
            {
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new ByteArrayContent(payload),
                };
            }
            return Json("{\"success\":false,\"code\":404,\"message\":\"not found\"}");
        });
        var api = new JtApiClient("https://example.test", handler) { SessionToken = "token" };
        var tempDir = Directory.CreateDirectory(Path.Combine(Path.GetTempPath(), "jt-netdisk-test-" + Guid.NewGuid().ToString("N"))).FullName;
        try
        {
            var source = Path.Combine(tempDir, "大文件.bin");
            await File.WriteAllBytesAsync(source, payload);
            var uploadReports = new List<UploadProgress>();
            var uploaded = await api.UploadNetdiskFileAsync("文档", source, new InlineProgress<UploadProgress>(uploadReports.Add));
            Assert.Equal("大文件.bin", uploaded.Name);
            Assert.Equal(10, uploaded.Size);
            Assert.Equal(3, chunkBodies.Count);
            Assert.Equal("0123", chunkBodies[0]);
            Assert.Equal("4567", chunkBodies[1]);
            Assert.Equal("89", chunkBodies[2]);
            Assert.Equal(10, uploadReports.Last().BytesSent);
            Assert.Equal("文档", JObject.Parse(prepareBody!)["dir"]!.Value<string>());
            Assert.Equal("up-1", JObject.Parse(completeBody!)["uploadId"]!.Value<string>());

            var target = Path.Combine(tempDir, "downloaded.bin");
            var downloadReports = new List<DownloadProgress>();
            var size = await api.DownloadNetdiskToFileAsync("文档/大文件.bin", target, new InlineProgress<DownloadProgress>(downloadReports.Add));
            Assert.Equal(10, size);
            Assert.Equal(payload, await File.ReadAllBytesAsync(target));
            Assert.Equal(10, downloadReports.Last().BytesReceived);
        }
        finally
        {
            Directory.Delete(tempDir, true);
        }
    }

    private static HttpResponseMessage Json(string body) => new(HttpStatusCode.OK)
    {
        Content = new StringContent(body, Encoding.UTF8, "application/json"),
    };
}
