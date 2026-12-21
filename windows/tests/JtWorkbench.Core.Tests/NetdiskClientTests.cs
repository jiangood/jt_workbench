using System.Net;
using System.Net.Http;
using System.Text;
using JtWorkbench.Core;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using System.Text.RegularExpressions;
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

    [Fact]
    public async Task SavesStarsAndDeletesNotesDirectlyOnNetdisk()
    {
        var reqs = new List<string>();
        var files = new Dictionary<string, byte[]>();
        var uploads = new Dictionary<string, (string Path, byte[] Bytes)>();
        var index = new JObject
        {
            ["v"] = 1,
            ["updatedAt"] = 1,
            ["folders"] = new JArray(),
            ["notes"] = new JObject(),
        };
        var handler = new FakeHandler(request =>
        {
            var uri = request.RequestUri!;
            reqs.Add(uri.Host + uri.AbsolutePath + uri.Query);
            if (uri.AbsolutePath.EndsWith("/api/storage/baidu/ticket"))
            {
                var body = JObject.Parse(request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
                var key = body.Value<string>("key") ?? "";
                var url = key.StartsWith("baidu:") ? "https://download.test/file?key=" + Uri.EscapeDataString(key) : "https://download.test/index";
                return Json(new JObject
                {
                    ["success"] = true, ["code"] = 200,
                    ["data"] = new JObject { ["supported"] = true, ["url"] = url, ["headers"] = new JObject { ["User-Agent"] = "pan.baidu.com" }, ["size"] = 10 },
                }.ToString());
            }
            if (uri.Host == "download.test")
            {
                if (uri.AbsolutePath == "/index") return Text(index.ToString(Formatting.None));
                var key = Uri.UnescapeDataString(uri.Query.Substring(uri.Query.IndexOf("key=") + 4));
                var path = "/apps/music-test-app/" + key.Substring("baidu:".Length);
                return Text(Encoding.UTF8.GetString(files.TryGetValue(path, out var data) ? data : Array.Empty<byte>()));
            }
            if (uri.AbsolutePath.EndsWith("/api/storage/baidu/upload/prepare"))
            {
                var body = JObject.Parse(request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
                var dir = body.Value<string>("dir") ?? "";
                var name = body.Value<string>("filename") ?? "";
                var uploadId = "up-" + uploads.Count;
                uploads[uploadId] = ("/apps/music-test-app/" + dir + "/" + name, Array.Empty<byte>());
                return Json(new JObject
                {
                    ["success"] = true, ["code"] = 200,
                    ["data"] = new JObject
                    {
                        ["supported"] = true, ["area"] = "netdisk", ["uploadId"] = uploadId,
                        ["objectName"] = "baidu:" + dir + "/" + name,
                        ["remotePath"] = "/apps/music-test-app/" + dir + "/" + name,
                        ["accessToken"] = "access-1", ["chunkSize"] = 4 * 1024 * 1024, ["size"] = body["size"],
                    },
                }.ToString());
            }
            if (uri.AbsolutePath.EndsWith("/api/storage/baidu/upload/complete"))
            {
                return Json("{\"success\":true,\"code\":200,\"data\":{\"supported\":true,\"area\":\"netdisk\",\"key\":\"k\",\"item\":{}}}");
            }
            if (uri.Host == "pan.baidu.com" && uri.Query.Contains("method=precreate"))
            {
                var form = Uri.UnescapeDataString(request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
                var path = Regex.Match(form, "(?:^|&)path=([^&]+)").Groups[1].Value;
                var uploadId = "bu-" + uploads.Count;
                uploads[uploadId] = (path, Array.Empty<byte>());
                return Json("{\"errno\":0,\"uploadid\":\"" + uploadId + "\",\"block_list\":[0]}");
            }
            if (uri.Host == "d.pcs.baidu.com") return Json("{\"errno\":0,\"servers\":[{\"server\":\"https://upload.test\"}]}");
            if (uri.Host == "upload.test")
            {
                var query = uri.Query;
                var upId = query.Substring(query.IndexOf("uploadid=") + 9).Split('&')[0];
                var raw = request.Content!.ReadAsByteArrayAsync().GetAwaiter().GetResult();
                var start = IndexOf(raw, Encoding.ASCII.GetBytes("\r\n\r\n")) + 4;
                var end = LastIndexOf(raw, Encoding.ASCII.GetBytes("\r\n--"));
                var payload = raw.Skip(start).Take(Math.Max(0, end - start)).ToArray();
                if (uploads.ContainsKey(upId)) uploads[upId] = (uploads[upId].Path, payload);
                return Json("{\"errno\":0}");
            }
            if (uri.Host == "pan.baidu.com" && uri.Query.Contains("method=create"))
            {
                var form = Uri.UnescapeDataString(request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
                var path = Regex.Match(form, "(?:^|&)path=([^&]+)").Groups[1].Value;
                files[path] = uploads.Values.Last(u => u.Path == path).Bytes;
                return Json("{\"errno\":0}");
            }
            return Json("{\"success\":false,\"code\":404,\"message\":\"not found\"}");
        });
        var tempDir = Directory.CreateDirectory(Path.Combine(Path.GetTempPath(), "jt-note-write-" + Guid.NewGuid().ToString("N"))).FullName;
        try
        {
            var api = new JtApiClient("https://example.test", handler, noteCachePath: Path.Combine(tempDir, "notes.db")) { SessionToken = "tok" };
            var saved = await api.SaveNoteAsync(null, "直连笔记", "这是客户端直写的内容", null);
            Assert.Equal(32, saved.Id.Length);
            Assert.Contains("这是客户端直写的内容", saved.Content ?? "");
            Assert.DoesNotContain(reqs, r => r.Contains("/api/note/create"));
            Assert.Contains("/apps/music-test-app/笔记/.jt/index.json", files.Keys);
            index = JObject.Parse(Encoding.UTF8.GetString(files["/apps/music-test-app/笔记/.jt/index.json"]));
            Assert.Equal("直连笔记", index["notes"]![saved.Id]!.Value<string>("title"));
            Assert.Contains(files.Values, v => Encoding.UTF8.GetString(v).Contains("这是客户端直写的内容"));

            await api.StarNoteAsync(saved.Id, true);
            index = JObject.Parse(Encoding.UTF8.GetString(files["/apps/music-test-app/笔记/.jt/index.json"]));
            Assert.True(index["notes"]![saved.Id]!.Value<bool>("starred"));
            Assert.DoesNotContain(reqs, r => r.Contains("/api/note/star"));

            await api.DeleteNoteAsync(saved.Id);
            index = JObject.Parse(Encoding.UTF8.GetString(files["/apps/music-test-app/笔记/.jt/index.json"]));
            Assert.False(string.IsNullOrWhiteSpace(index["notes"]![saved.Id]!.Value<string>("deletedAt")));
            Assert.DoesNotContain(reqs, r => r.Contains("/api/note/delete"));
        }
        finally
        {
            Directory.Delete(tempDir, true);
        }
    }

    private static int LastIndexOf(byte[] haystack, byte[] needle)
    {
        for (var i = haystack.Length - needle.Length; i >= 0; i--)
        {
            var ok = true;
            for (var j = 0; j < needle.Length; j++)
            {
                if (haystack[i + j] != needle[j]) { ok = false; break; }
            }
            if (ok) return i;
        }
        return -1;
    }

    private static int IndexOf(byte[] haystack, byte[] needle)
    {
        for (var i = 0; i <= haystack.Length - needle.Length; i++)
        {
            var ok = true;
            for (var j = 0; j < needle.Length; j++)
            {
                if (haystack[i + j] != needle[j]) { ok = false; break; }
            }
            if (ok) return i;
        }
        return -1;
    }

    [Fact]
    public async Task SyncsNotesFromNetdiskIntoLocalSqliteAndSupportsOfflineSearch()
    {
        var reqs = new List<string>();
        var online = true;
        var indexJson = new JObject
        {
            ["v"] = 1,
            ["updatedAt"] = 1000,
            ["folders"] = new JArray(new JObject { ["id"] = "f1", ["name"] = "工作" }),
            ["notes"] = new JObject
            {
                ["n1"] = new JObject
                {
                    ["id"] = "n1",
                    ["title"] = "测试笔记",
                    ["folderId"] = "f1",
                    ["starred"] = true,
                    ["updateTime"] = "2026-12-21T10:00:00",
                    ["createTime"] = "2026-12-21T09:00:00",
                    ["file"] = "baidu:笔记/工作/测试笔记-n1.md",
                    ["encrypted"] = false,
                },
                ["n2"] = new JObject
                {
                    ["id"] = "n2",
                    ["title"] = "另一篇",
                    ["starred"] = false,
                    ["updateTime"] = "2026-12-21T08:00:00",
                    ["file"] = "baidu:笔记/另一篇-n2.md",
                    ["encrypted"] = false,
                },
            },
        };
        var marker = "<!-- jt-note-meta: " + Convert.ToBase64String(Encoding.UTF8.GetBytes("{}")) + " -->\n";
        var handler = new FakeHandler(request =>
        {
            var uri = request.RequestUri!;
            reqs.Add(uri.Host + uri.AbsolutePath);
            if (!online)
            {
                if (uri.Host == "example.test") return Json("{\"success\":false,\"code\":500,\"message\":\"offline\"}");
                return new HttpResponseMessage(HttpStatusCode.ServiceUnavailable);
            }
            if (uri.AbsolutePath.EndsWith("/api/storage/baidu/ticket"))
            {
                var body = JObject.Parse(request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
                var key = body.Value<string>("key") ?? "";
                var pathValue = body.Value<string>("path") ?? "";
                var url = pathValue == "笔记/.jt/index.json"
                    ? "https://download.test/index"
                    : (key.Contains("n1") ? "https://download.test/note1" : "https://download.test/note2");
                return Json(new JObject
                {
                    ["success"] = true,
                    ["code"] = 200,
                    ["data"] = new JObject
                    {
                        ["supported"] = true,
                        ["url"] = url,
                        ["headers"] = new JObject { ["User-Agent"] = "pan.baidu.com" },
                        ["size"] = 100,
                    },
                }.ToString());
            }
            if (uri.Host == "download.test")
            {
                if (uri.AbsolutePath == "/index") return Text(indexJson.ToString());
                if (uri.AbsolutePath == "/note1") return Text(marker + "这是一篇可搜索的正文 关键内容");
                return Text(marker + "其他内容");
            }
            return Json("{\"success\":false,\"code\":404,\"message\":\"not found\"}");
        });
        var tempDir = Directory.CreateDirectory(Path.Combine(Path.GetTempPath(), "jt-note-cache-" + Guid.NewGuid().ToString("N"))).FullName;
        try
        {
            var dbPath = Path.Combine(tempDir, "notes.db");
            var api = new JtApiClient("https://example.test", handler, noteCachePath: dbPath) { SessionToken = "tok" };
            var folders = await api.GetNoteFoldersAsync();
            Assert.Single(folders);
            Assert.Equal("工作", folders[0].Name);
            var all = await api.GetNotesAsync();
            Assert.Equal(2, all.Count);
            Assert.Contains(all, x => x.Id == "n1" && x.Content != null && x.Content.Contains("关键内容") && x.FolderName == "工作");
            var search = await api.GetNotesAsync(keyword: "关键");
            Assert.Single(search);
            Assert.Equal("n1", search[0].Id);
            var starred = await api.GetNotesAsync(starred: true);
            Assert.Single(starred);
            Assert.Equal("n1", starred[0].Id);
            Assert.True(File.Exists(dbPath));
            Assert.Contains(reqs, r => r.StartsWith("download.test/"));
            Assert.DoesNotContain(reqs, r => r.EndsWith("/api/note/page"));
            Assert.DoesNotContain(reqs, r => r.EndsWith("/api/note/folders"));

            // 离线：直连/后端均失败时走 SQLite 缓存搜索与打开
            online = false;
            var offlineSearch = await api.GetNotesAsync(keyword: "关键");
            Assert.Single(offlineSearch);
            Assert.Equal("n1", offlineSearch[0].Id);
            var info = await api.GetNoteInfoAsync("n1");
            Assert.NotNull(info);
            Assert.Contains("关键内容", info!.Content ?? "");
            var offlineFolders = await api.GetNoteFoldersAsync();
            Assert.Single(offlineFolders);
        }
        finally
        {
            Directory.Delete(tempDir, true);
        }
    }

    [Fact]
    public async Task UploadsDirectlyToBaiduViaGenericSessionWithoutCookie()
    {
        var payload = Encoding.UTF8.GetBytes("0123456789");
        var requested = new List<string>();
        var directCookies = new List<string?>();
        var partSeq = new List<string>();
        var handler = new FakeHandler(request =>
        {
            var uri = request.RequestUri!;
            requested.Add(uri.Host + uri.AbsolutePath);
            if (uri.AbsolutePath.EndsWith("/api/storage/baidu/upload/prepare"))
            {
                var body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
                var area = JObject.Parse(body).Value<string>("area");
                return Json(new JObject
                {
                    ["success"] = true,
                    ["code"] = 200,
                    ["data"] = new JObject
                    {
                        ["supported"] = true,
                        ["area"] = area,
                        ["uploadId"] = "up-direct",
                        ["remotePath"] = "/apps/music-test-app/文档/直连.bin",
                        ["accessToken"] = "access-1",
                        ["chunkSize"] = 4,
                        ["size"] = payload.Length,
                    },
                }.ToString());
            }
            if (uri.AbsolutePath.EndsWith("/api/storage/baidu/upload/complete"))
            {
                return Json("{\"success\":true,\"code\":200,\"data\":{\"supported\":true,\"area\":\"netdisk\",\"key\":\"baidu:文档/直连.bin\",\"item\":{\"path\":\"文档/直连.bin\",\"name\":\"直连.bin\",\"isDir\":false,\"size\":10}}}");
            }
            if (uri.Host == "pan.baidu.com")
            {
                directCookies.Add(request.Headers.TryGetValues("Cookie", out var values) ? string.Join(";", values) : null);
                if (uri.Query.Contains("method=precreate"))
                {
                    return Json("{\"errno\":0,\"uploadid\":\"u1\"}");
                }
                if (uri.Query.Contains("method=create"))
                {
                    return Json("{\"errno\":0}");
                }
            }
            if (uri.Host == "d.pcs.baidu.com")
            {
                directCookies.Add(request.Headers.TryGetValues("Cookie", out var values) ? string.Join(";", values) : null);
                return Json("{\"errno\":0,\"servers\":[{\"server\":\"https://upload.test\"}]}");
            }
            if (uri.Host == "upload.test")
            {
                directCookies.Add(request.Headers.TryGetValues("Cookie", out var values) ? string.Join(";", values) : null);
                var query = uri.Query;
                var seq = query.Contains("partseq=") ? query.Split("partseq=")[1].Split('&')[0] : "";
                partSeq.Add(seq);
                return Json("{\"errno\":0}");
            }
            return Json("{\"success\":false,\"code\":404,\"message\":\"not found\"}");
        });
        var api = new JtApiClient("https://example.test", handler) { SessionToken = "token" };
        var tempDir = Directory.CreateDirectory(Path.Combine(Path.GetTempPath(), "jt-direct-upload-" + Guid.NewGuid().ToString("N"))).FullName;
        try
        {
            var source = Path.Combine(tempDir, "直连.bin");
            await File.WriteAllBytesAsync(source, payload);
            var reports = new List<UploadProgress>();
            var uploaded = await api.UploadNetdiskFileAsync("文档", source, new InlineProgress<UploadProgress>(reports.Add));
            Assert.Equal("直连.bin", uploaded.Name);
            Assert.Equal(10, uploaded.Size);
            Assert.Equal(new[] { "0", "1", "2" }, partSeq.OrderBy(x => x).ToArray());
            Assert.Contains(requested, url => url.EndsWith("/api/storage/baidu/upload/prepare"));
            Assert.DoesNotContain(requested, url => url.EndsWith("/api/netdisk/upload/prepare"));
            Assert.All(directCookies, cookie => Assert.Null(cookie));
            Assert.Equal(10, reports.Last().BytesSent);
        }
        finally
        {
            Directory.Delete(tempDir, true);
        }
    }

    [Fact]
    public async Task DownloadsDirectlyViaBaiduTicketWithoutSessionCookie()
    {
        var payload = Encoding.UTF8.GetBytes("direct-baidu-bytes-via-ticket");
        var requested = new List<string>();
        string? directCookie = null;
        var handler = new FakeHandler(request =>
        {
            var uri = request.RequestUri!;
            requested.Add(uri.Host + uri.AbsolutePath);
            if (uri.AbsolutePath.EndsWith("/api/storage/baidu/ticket"))
            {
                var body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
                var area = JObject.Parse(body).Value<string>("area");
                var url = "https://download.test/dlink?area=" + Uri.EscapeDataString(area ?? "");
                var ticket = new JObject
                {
                    ["supported"] = true,
                    ["url"] = url,
                    ["headers"] = new JObject { ["User-Agent"] = "pan.baidu.com" },
                    ["size"] = payload.Length,
                };
                if (area == "book") ticket["version"] = "v-direct";
                return Json(new JObject
                {
                    ["success"] = true,
                    ["code"] = 200,
                    ["data"] = ticket,
                }.ToString());
            }
            if (uri.Host == "download.test")
            {
                directCookie = request.Headers.TryGetValues("Cookie", out var values)
                    ? string.Join(";", values)
                    : null;
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new ByteArrayContent(payload),
                };
            }
            return Json("{\"success\":false,\"code\":404,\"message\":\"not found\"}");
        });
        var api = new JtApiClient("https://example.test", handler) { SessionToken = "token" };
        var tempDir = Directory.CreateDirectory(Path.Combine(Path.GetTempPath(), "jt-direct-test-" + Guid.NewGuid().ToString("N"))).FullName;
        try
        {
            var netdiskTarget = Path.Combine(tempDir, "direct.bin");
            var size = await api.DownloadNetdiskToFileAsync("文档/直连.bin", netdiskTarget);
            Assert.Equal(payload.Length, size);
            Assert.Equal(payload, await File.ReadAllBytesAsync(netdiskTarget));
            Assert.Null(directCookie);

            var bookTarget = Path.Combine(tempDir, "direct.epub");
            var book = await api.DownloadBookToFileAsync("b-direct", bookTarget);
            Assert.Equal("v-direct", book.Version);
            Assert.Equal(payload.Length, book.Size);
            Assert.Equal(payload, await File.ReadAllBytesAsync(bookTarget));
            Assert.Contains(requested, url => url.EndsWith("/api/storage/baidu/ticket"));
            Assert.Contains("download.test/dlink", requested);
            Assert.DoesNotContain(requested, url => url.EndsWith("/api/book/file/b-direct"));
            Assert.DoesNotContain(requested, url => url.EndsWith("/api/netdisk/download"));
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

    private static HttpResponseMessage Text(string body) => new(HttpStatusCode.OK)
    {
        Content = new StringContent(body, Encoding.UTF8, "text/plain"),
    };
}
