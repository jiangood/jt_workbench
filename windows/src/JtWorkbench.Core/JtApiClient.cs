using System.Net.Http;
using System.Net;
using System.Net.Http.Headers;
using System.Text;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace JtWorkbench.Core;

public sealed class JtApiClient
{
    private readonly HttpClient _http;
    private readonly HttpClient _downloadHttp;
    private readonly HttpClient _uploadHttp;
    private readonly string _baseUrl;

    public string? SessionToken { get; set; }

    public string BaseUrl => _baseUrl;

    public JtApiClient(string baseUrl, HttpMessageHandler? handler = null)
    {
        _baseUrl = (baseUrl ?? "").Trim().TrimEnd('/');
        handler ??= new HttpClientHandler
        {
            UseCookies = false,
            AutomaticDecompression = DecompressionMethods.GZip | DecompressionMethods.Deflate,
        };
        _http = new HttpClient(handler)
        {
            Timeout = TimeSpan.FromMinutes(5),
        };
        _http.DefaultRequestHeaders.UserAgent.ParseAdd("JtWorkbench-Windows");
        _downloadHttp = new HttpClient(handler)
        {
            Timeout = TimeSpan.FromMinutes(30),
        };
        _downloadHttp.DefaultRequestHeaders.UserAgent.ParseAdd("JtWorkbench-Windows");
        _uploadHttp = new HttpClient(handler)
        {
            Timeout = TimeSpan.FromMinutes(30),
        };
        _uploadHttp.DefaultRequestHeaders.UserAgent.ParseAdd("JtWorkbench-Windows");
    }

    private string BuildUrl(string path, string? query = null)
    {
        var url = _baseUrl + "/api/" + path.TrimStart('/');
        if (!string.IsNullOrWhiteSpace(query)) url += "?" + query;
        return url;
    }

    private HttpRequestMessage NewRequest(HttpMethod method, string path, string? query = null)
    {
        var request = new HttpRequestMessage(method, BuildUrl(path, query));
        if (!string.IsNullOrWhiteSpace(SessionToken))
        {
            request.Headers.TryAddWithoutValidation("Cookie", "JSESSIONID=" + SessionToken);
        }
        return request;
    }

    private static StringContent JsonBody(JToken payload)
    {
        return new StringContent(payload.ToString(Formatting.None), Encoding.UTF8, "application/json");
    }

    private async Task<JObject> SendForJsonAsync(HttpRequestMessage request, CancellationToken cancellationToken, HttpClient? httpClient = null)
    {
        try
        {
            using var response = await (httpClient ?? _http).SendAsync(request, cancellationToken).ConfigureAwait(false);
            var raw = await response.Content.ReadAsStringAsync().ConfigureAwait(false);
            if (response.StatusCode == HttpStatusCode.Unauthorized)
            {
                throw new UnauthorizedException();
            }
            JObject root;
            try
            {
                root = JObject.Parse(raw);
            }
            catch (Exception)
            {
                throw new ApiException($"服务器返回异常（HTTP {(int)response.StatusCode}）", (int)response.StatusCode);
            }
            if (root.Value<bool?>("success") != true)
            {
                var code = root.Value<int?>("code") ?? 500;
                var message = root.Value<string>("message");
                if (code == 401) throw new UnauthorizedException();
                throw new ApiException(string.IsNullOrWhiteSpace(message) ? $"请求失败（{code}）" : message!, code);
            }
            return root;
        }
        catch (ApiException)
        {
            throw;
        }
        catch (UnauthorizedException)
        {
            throw;
        }
        catch (TaskCanceledException)
        {
            throw new ApiException("请求超时，请检查网络");
        }
        catch (HttpRequestException ex)
        {
            throw new ApiException("网络请求失败：" + ex.Message);
        }
    }

    private async Task<JObject> GetJsonAsync(string path, string? query = null, CancellationToken ct = default)
    {
        using var request = NewRequest(HttpMethod.Get, path, query);
        return await SendForJsonAsync(request, ct).ConfigureAwait(false);
    }

    private async Task<JObject> PostJsonAsync(string path, JToken? body = null, string? query = null, CancellationToken ct = default)
    {
        using var request = NewRequest(HttpMethod.Post, path, query);
        request.Content = JsonBody(body ?? new JObject());
        return await SendForJsonAsync(request, ct).ConfigureAwait(false);
    }

    // ---------------- Auth ----------------

    public async Task<UserInfo> LoginAsync(string username, string password, CancellationToken ct = default)
    {
        var body = new JObject
        {
            ["username"] = (username ?? "").Trim(),
            ["password"] = PasswordCodec.Encode(password ?? ""),
        };
        using var request = NewRequest(HttpMethod.Post, "auth/login", "rememberMe=true");
        request.Content = JsonBody(body);
        using var response = await _http.SendAsync(request, ct).ConfigureAwait(false);
        var raw = await response.Content.ReadAsStringAsync().ConfigureAwait(false);
        JObject root;
        try
        {
            root = JObject.Parse(raw);
        }
        catch (Exception)
        {
            throw new ApiException($"服务器返回异常（HTTP {(int)response.StatusCode}）");
        }
        if (root.Value<bool?>("success") != true)
        {
            throw new ApiException(root.Value<string>("message") ?? "登录失败", root.Value<int?>("code") ?? 500);
        }
        if (response.Headers.TryGetValues("Set-Cookie", out var cookies))
        {
            foreach (var cookie in cookies)
            {
                var idx = cookie.IndexOf("JSESSIONID=", StringComparison.OrdinalIgnoreCase);
                if (idx < 0) continue;
                var rest = cookie.Substring(idx + "JSESSIONID=".Length);
                var semi = rest.IndexOf(';');
                SessionToken = (semi >= 0 ? rest.Substring(0, semi) : rest).Trim();
                break;
            }
        }
        if (string.IsNullOrWhiteSpace(SessionToken))
        {
            throw new ApiException("登录响应缺少会话 Cookie");
        }
        return await GetLoginInfoAsync(ct).ConfigureAwait(false);
    }

    public async Task<UserInfo> GetLoginInfoAsync(CancellationToken ct = default)
    {
        var root = await GetJsonAsync("public/login-info", null, ct).ConfigureAwait(false);
        var data = root["data"] as JObject ?? throw new UnauthorizedException();
        var info = data["loginInfo"] as JObject ?? data;
        var permissions = (info["permissions"] as JArray)?
            .Select(token => token.Value<string>() ?? "")
            .Where(code => !string.IsNullOrWhiteSpace(code))
            .ToList() ?? new List<string>();
        return new UserInfo
        {
            Id = info.Value<string>("id") ?? "",
            Name = BlankTo(info.Value<string>("name"), info.Value<string>("account") ?? ""),
            Account = info.Value<string>("account") ?? "",
            Permissions = permissions,
        };
    }

    public async Task LogoutAsync(CancellationToken ct = default)
    {
        try { await PostJsonAsync("auth/logout", new JObject(), null, ct).ConfigureAwait(false); }
        catch { /* 忽略退出异常 */ }
        SessionToken = null;
    }

    // ---------------- Notes ----------------

    public async Task<List<NoteFolder>> GetNoteFoldersAsync(CancellationToken ct = default)
    {
        var root = await GetJsonAsync("note/folders", null, ct).ConfigureAwait(false);
        var result = new List<NoteFolder>();
        foreach (var item in root["data"] as JArray ?? new JArray())
        {
            if (item is not JObject o) continue;
            result.Add(new NoteFolder
            {
                Id = o.Value<string>("id") ?? "",
                Name = BlankTo(o.Value<string>("name"), "未命名文件夹"),
            });
        }
        return result;
    }

    public async Task CreateFolderAsync(string name, string? parentId = null, CancellationToken ct = default)
    {
        var body = new JObject { ["name"] = name.Trim() };
        if (!string.IsNullOrWhiteSpace(parentId)) body["parentId"] = parentId;
        await PostJsonAsync("note/folders", body, null, ct).ConfigureAwait(false);
    }

    public async Task UpdateFolderAsync(string id, string name, CancellationToken ct = default)
    {
        await PostJsonAsync("note/folders/update", new JObject { ["id"] = id, ["name"] = name.Trim() }, null, ct).ConfigureAwait(false);
    }

    public async Task DeleteFolderAsync(string id, CancellationToken ct = default)
    {
        using var request = NewRequest(HttpMethod.Delete, "note/folders/" + Uri.EscapeDataString(id));
        await SendForJsonAsync(request, ct).ConfigureAwait(false);
    }

    public async Task<List<NoteItem>> GetNotesAsync(bool trash = false, bool starred = false, string? keyword = null, string? folderId = null, CancellationToken ct = default)
    {
        var query = "page=1&size=100&sort=updateTime,desc";
        if (trash) query += "&trash=true";
        if (starred) query += "&starred=true";
        if (!string.IsNullOrWhiteSpace(folderId)) query += "&folderId=" + Uri.EscapeDataString(folderId!);
        var body = new JObject();
        if (!string.IsNullOrWhiteSpace(keyword)) body["keyword"] = keyword!.Trim();
        var root = await PostJsonAsync("note/page", body, query, ct).ConfigureAwait(false);
        var arr = (root["data"] as JObject)?["content"] as JArray ?? new JArray();
        return ParseNotes(arr);
    }

    public async Task<NoteItem?> GetNoteInfoAsync(string id, CancellationToken ct = default)
    {
        var root = await GetJsonAsync("note/info/" + Uri.EscapeDataString(id), null, ct).ConfigureAwait(false);
        var data = root["data"] as JObject;
        return data == null ? null : ParseNote(data);
    }

    public async Task<NoteItem?> UnlockNoteAsync(string id, string password, CancellationToken ct = default)
    {
        var root = await PostJsonAsync("note/unlock", new JObject { ["id"] = id, ["password"] = password }, null, ct).ConfigureAwait(false);
        var data = root["data"] as JObject;
        return data == null ? null : ParseNote(data);
    }

    public async Task<NoteItem> SaveNoteAsync(string? id, string title, string content, string? folderId = null, bool encrypted = false, string? password = null, CancellationToken ct = default)
    {
        var body = new JObject
        {
            ["title"] = (title ?? "").Trim(),
            ["content"] = content ?? "",
            ["folderId"] = string.IsNullOrWhiteSpace(folderId) ? null : folderId,
            ["encrypted"] = encrypted,
        };
        if (!string.IsNullOrEmpty(id)) body["id"] = id;
        if (!string.IsNullOrEmpty(password)) body["password"] = password;
        var path = string.IsNullOrEmpty(id) ? "note/create" : "note/update";
        var root = await PostJsonAsync(path, body, null, ct).ConfigureAwait(false);
        var data = root["data"] as JObject ?? throw new ApiException("保存笔记失败");
        return ParseNote(data);
    }

    public Task DeleteNoteAsync(string id, CancellationToken ct = default) =>
        PostJsonAsync("note/delete", new JObject { ["id"] = id }, null, ct);

    public Task RestoreNoteAsync(string id, CancellationToken ct = default) =>
        PostJsonAsync("note/restore", new JObject { ["id"] = id }, null, ct);

    public Task PurgeNoteAsync(string id, CancellationToken ct = default) =>
        PostJsonAsync("note/purge", new JObject { ["id"] = id }, null, ct);

    public Task StarNoteAsync(string id, bool starred, CancellationToken ct = default) =>
        PostJsonAsync("note/star", new JObject { ["id"] = id, ["starred"] = starred }, null, ct);

    private static List<NoteItem> ParseNotes(JArray arr)
    {
        var list = new List<NoteItem>();
        foreach (var token in arr)
        {
            if (token is JObject o) list.Add(ParseNote(o));
        }
        return list;
    }

    private static NoteItem ParseNote(JObject o) => new NoteItem
    {
        Id = o.Value<string>("id") ?? "",
        Title = BlankTo(o.Value<string>("title"), "无标题笔记"),
        Content = o.Value<string>("content"),
        FolderId = o.Value<string>("folderId"),
        FolderName = o.Value<string>("folderName"),
        Encrypted = o.Value<bool?>("encrypted") ?? false,
        Starred = o.Value<bool?>("starred") ?? false,
        DeletedAt = o.Value<string>("deletedAt"),
        UpdateTime = o.Value<string>("updateTime"),
    };

    // ---------------- Reminders ----------------

    public async Task<List<ReminderItem>> GetRemindersAsync(CancellationToken ct = default)
    {
        var root = await PostJsonAsync("reminder/page", new JObject(), "page=1&size=200", ct).ConfigureAwait(false);
        var arr = (root["data"] as JObject)?["content"] as JArray ?? new JArray();
        var list = new List<ReminderItem>();
        foreach (var token in arr)
        {
            if (token is not JObject o) continue;
            list.Add(new ReminderItem
            {
                Id = o.Value<string>("id") ?? "",
                Title = BlankTo(o.Value<string>("title"), "未命名提醒"),
                Description = o.Value<string>("description"),
                Type = o.Value<string>("type"),
                Lunar = o.Value<bool?>("lunar") ?? false,
                LunarMonth = o.Value<int?>("lunarMonth"),
                LunarDay = o.Value<int?>("lunarDay"),
                LunarLeap = o.Value<bool?>("lunarLeap") ?? false,
                EventDate = o.Value<string>("eventDate"),
                RemindOffsets = o.Value<int?>("remindOffsets"),
                RemindOffsetsJson = o.Value<string>("remindOffsetsJson"),
                RemindAt = o.Value<string>("remindAt"),
                Enabled = o.Value<bool?>("enabled") ?? true,
                Status = o.Value<string>("status"),
                CountdownDays = o.Value<int?>("countdownDays"),
                NextOccurrenceDate = o.Value<string>("nextOccurrenceDate"),
                LastError = o.Value<string>("lastError"),
            });
        }
        return list;
    }

    public Task SaveReminderAsync(JObject payload, CancellationToken ct = default) =>
        PostJsonAsync("reminder/save", payload, null, ct);

    public Task ToggleReminderAsync(string id, bool enabled, CancellationToken ct = default) =>
        PostJsonAsync("reminder/toggle", new JObject { ["id"] = id, ["enabled"] = enabled }, null, ct);

    public Task DeleteReminderAsync(string id, CancellationToken ct = default) =>
        PostJsonAsync("reminder/delete", new JObject { ["id"] = id }, null, ct);

    // ---------------- Books ----------------

    public async Task<List<BookItem>> GetBooksAsync(string? keyword = null, CancellationToken ct = default)
    {
        var query = "page=1&size=100&order=recent";
        if (!string.IsNullOrWhiteSpace(keyword)) query += "&keyword=" + Uri.EscapeDataString(keyword!.Trim());
        var root = await PostJsonAsync("book/page", new JObject(), query, ct).ConfigureAwait(false);
        var arr = (root["data"] as JObject)?["content"] as JArray ?? new JArray();
        var list = new List<BookItem>();
        foreach (var token in arr)
        {
            if (token is JObject o) list.Add(ParseBook(o));
        }
        return list;
    }

    public async Task<BookItem> UploadBookAsync(string fileName, byte[] bytes, CancellationToken ct = default)
    {
        using var form = new MultipartFormDataContent();
        // .NET 的多部分表单对非 ASCII 文件名兼容性差，使用安全的 ASCII 文件名
        var safeNameText = string.IsNullOrWhiteSpace(fileName)
            ? "upload.epub"
            : new string(fileName.Select(ch => ch < 128 ? ch : '_').ToArray());
        if (!safeNameText.EndsWith(".epub", StringComparison.OrdinalIgnoreCase) &&
            !safeNameText.EndsWith(".pdf", StringComparison.OrdinalIgnoreCase)) safeNameText += ".epub";
        var content = new ByteArrayContent(bytes);
        content.Headers.ContentType = new MediaTypeHeaderValue(
            safeNameText.EndsWith(".pdf", StringComparison.OrdinalIgnoreCase) ? "application/pdf" : "application/epub+zip");
        form.Add(content, "file", safeNameText);
        using var request = NewRequest(HttpMethod.Post, "book/upload");
        request.Content = form;
        var root = await SendForJsonAsync(request, ct).ConfigureAwait(false);
        var data = root["data"] as JObject ?? throw new ApiException("上传失败");
        return ParseBook(data);
    }

    public async Task<string> UploadImageAsync(string fileName, byte[] bytes, string mimeType = "application/octet-stream", CancellationToken ct = default)
    {
        using var form = new MultipartFormDataContent();
        var content = new ByteArrayContent(bytes);
        content.Headers.ContentType = MediaTypeHeaderValue.Parse(mimeType);
        var safeName = string.IsNullOrWhiteSpace(fileName)
            ? "image.png"
            : new string(fileName.Select(ch => ch < 128 && ch != '"' && ch != '\\' ? ch : '_').ToArray());
        form.Add(content, "file", safeName);
        form.Add(new StringContent("true"), "isPublic");
        using var request = NewRequest(HttpMethod.Post, "sys-file/upload-image");
        request.Content = form;
        var root = await SendForJsonAsync(request, ct).ConfigureAwait(false);
        var data = root["data"] as JObject ?? throw new ApiException("图片上传失败");
        var objectName = data.Value<string>("objectName");
        if (string.IsNullOrWhiteSpace(objectName)) throw new ApiException("图片上传失败");
        return objectName!;
    }

    public async Task<byte[]> DownloadBookAsync(string bookId, CancellationToken ct = default)
    {
        using var request = NewRequest(HttpMethod.Get, "book/file/" + Uri.EscapeDataString(bookId));
        using var response = await _http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct).ConfigureAwait(false);
        if (response.StatusCode == HttpStatusCode.Unauthorized) throw new UnauthorizedException();
        if (!response.IsSuccessStatusCode) throw new ApiException($"下载书籍失败（HTTP {(int)response.StatusCode}）");
        return await response.Content.ReadAsByteArrayAsync().ConfigureAwait(false);
    }

    public async Task<DownloadedBook> DownloadBookToFileAsync(
        string bookId,
        string targetPath,
        IProgress<DownloadProgress>? progress = null,
        CancellationToken ct = default)
    {
        try
        {
            using var request = NewRequest(HttpMethod.Get, "book/file/" + Uri.EscapeDataString(bookId));
            using var response = await _downloadHttp.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct).ConfigureAwait(false);
            if (response.StatusCode == HttpStatusCode.Unauthorized) throw new UnauthorizedException();
            if (!response.IsSuccessStatusCode) throw new ApiException($"下载书籍失败（HTTP {(int)response.StatusCode}）");
            string? version = null;
            if (response.Headers.TryGetValues("X-Book-Version", out var versions))
            {
                version = System.Linq.Enumerable.FirstOrDefault(versions);
            }
            if (string.IsNullOrWhiteSpace(version) && response.Headers.ETag != null)
            {
                version = response.Headers.ETag.Tag?.Trim('"');
            }
            var total = response.Content.Headers.ContentLength;
            if (total is <= 0) total = null;
            var dir = Path.GetDirectoryName(targetPath);
            if (!string.IsNullOrWhiteSpace(dir)) Directory.CreateDirectory(dir!);
            using var input = await response.Content.ReadAsStreamAsync().ConfigureAwait(false);
            using var output = File.Create(targetPath);
            var buffer = new byte[64 * 1024];
            long received = 0;
            long lastReport = 0;
            var watch = System.Diagnostics.Stopwatch.StartNew();
            progress?.Report(new DownloadProgress(0, total));
            while (true)
            {
                var read = await input.ReadAsync(buffer, 0, buffer.Length, ct).ConfigureAwait(false);
                if (read <= 0) break;
                await output.WriteAsync(buffer, 0, read, ct).ConfigureAwait(false);
                received += read;
                if (watch.ElapsedMilliseconds - lastReport >= 100)
                {
                    lastReport = watch.ElapsedMilliseconds;
                    progress?.Report(new DownloadProgress(received, total));
                }
            }
            await output.FlushAsync(ct).ConfigureAwait(false);
            progress?.Report(new DownloadProgress(received, total));
            return new DownloadedBook
            {
                Version = string.IsNullOrWhiteSpace(version) ? null : version!.Trim(),
                Size = received,
            };
        }
        catch (UnauthorizedException)
        {
            TryDelete(targetPath);
            throw;
        }
        catch (ApiException)
        {
            TryDelete(targetPath);
            throw;
        }
        catch (TaskCanceledException)
        {
            TryDelete(targetPath);
            throw new ApiException("下载书籍失败：请求超时");
        }
        catch (HttpRequestException ex)
        {
            TryDelete(targetPath);
            throw new ApiException("下载书籍失败：" + ex.Message);
        }
        catch
        {
            TryDelete(targetPath);
            throw;
        }
    }

    private static void TryDelete(string path)
    {
        try
        {
            if (File.Exists(path)) File.Delete(path);
        }
        catch
        {
            /* 忽略清理失败 */
        }
    }

    public async Task SaveBookProgressAsync(string bookId, int progress, CancellationToken ct = default)
    {
        try
        {
            await PostJsonAsync("book/progress/" + Uri.EscapeDataString(bookId),
                new JObject { ["progress"] = Math.Max(0, Math.Min(100, progress)) }, null, ct).ConfigureAwait(false);
        }
        catch { /* 进度保存失败不打断阅读 */ }
    }

    public async Task MarkBookReadingAsync(string bookId, CancellationToken ct = default)
    {
        try { await PostJsonAsync("book/reading/" + Uri.EscapeDataString(bookId), new JObject(), null, ct).ConfigureAwait(false); }
        catch { /* 忽略 */ }
    }

    private static BookItem ParseBook(JObject o) => new BookItem
    {
        Id = o.Value<string>("id") ?? "",
        Title = BlankTo(o.Value<string>("title"), "未命名书籍"),
        Status = o.Value<string>("status"),
        Progress = o.Value<int?>("progress") ?? 0,
        Format = o.Value<string>("format"),
        Filename = o.Value<string>("filename"),
        Size = o.Value<long?>("size"),
        LastReadAt = o.Value<long?>("lastReadAt"),
        UpdateTime = o.Value<string>("updateTime"),
        Version = o.Value<string>("version"),
    };

    private static async Task ReadExactAsync(Stream stream, byte[] buffer, CancellationToken ct)
    {
        var offset = 0;
        while (offset < buffer.Length)
        {
            var read = await stream.ReadAsync(buffer, offset, buffer.Length - offset, ct).ConfigureAwait(false);
            if (read <= 0) throw new ApiException("读取待上传文件失败");
            offset += read;
        }
    }

    // ---------------- App update ----------------

    public async Task<ReleaseInfo> GetLatestReleaseAsync(CancellationToken ct = default)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, "https://api.github.com/repos/jiangood/jt_workbench/releases/latest");
        request.Headers.TryAddWithoutValidation("Accept", "application/vnd.github+json");
        request.Headers.TryAddWithoutValidation("User-Agent", "JtWorkbench-Windows");
        try
        {
            using var response = await _http.SendAsync(request, ct).ConfigureAwait(false);
            var raw = await response.Content.ReadAsStringAsync().ConfigureAwait(false);
            if (!response.IsSuccessStatusCode) throw new ApiException($"检查更新失败（HTTP {(int)response.StatusCode}）");
            var root = JObject.Parse(raw);
            var info = new ReleaseInfo
            {
                Version = (root.Value<string>("tag_name") ?? "").Trim().TrimStart('v', 'V'),
                HtmlUrl = root.Value<string>("html_url") ?? "",
            };
            foreach (var asset in root["assets"] as JArray ?? new JArray())
            {
                var name = asset.Value<string>("name") ?? "";
                var url = asset.Value<string>("browser_download_url");
                if (string.IsNullOrWhiteSpace(url)) continue;
                if (name.EndsWith("-setup.exe", StringComparison.OrdinalIgnoreCase)) info.WindowsInstallerUrl = url;
                else if (name.EndsWith(".apk", StringComparison.OrdinalIgnoreCase)) info.ApkUrl = url;
            }
            return info;
        }
        catch (ApiException) { throw; }
        catch (TaskCanceledException) { throw new ApiException("检查更新超时"); }
        catch (HttpRequestException ex) { throw new ApiException("检查更新失败：" + ex.Message); }
    }

    public async Task DownloadFileAsync(
        string url,
        string targetPath,
        IProgress<DownloadProgress>? progress = null,
        CancellationToken ct = default)
    {
        try
        {
            using var response = await _downloadHttp.GetAsync(url, HttpCompletionOption.ResponseHeadersRead, ct).ConfigureAwait(false);
            if (!response.IsSuccessStatusCode)
            {
                throw new ApiException($"下载失败（HTTP {(int)response.StatusCode}）");
            }
            var total = response.Content.Headers.ContentLength;
            if (total is <= 0) total = null;
            using var input = await response.Content.ReadAsStreamAsync().ConfigureAwait(false);
            using var output = File.Create(targetPath);
            var buffer = new byte[64 * 1024];
            long received = 0;
            var lastReport = 0L;
            var watch = System.Diagnostics.Stopwatch.StartNew();
            progress?.Report(new DownloadProgress(0, total));
            while (true)
            {
                var read = await input.ReadAsync(buffer, 0, buffer.Length, ct).ConfigureAwait(false);
                if (read <= 0) break;
                await output.WriteAsync(buffer, 0, read, ct).ConfigureAwait(false);
                received += read;
                if (watch.ElapsedMilliseconds - lastReport >= 100)
                {
                    lastReport = watch.ElapsedMilliseconds;
                    progress?.Report(new DownloadProgress(received, total));
                }
            }
            await output.FlushAsync(ct).ConfigureAwait(false);
            progress?.Report(new DownloadProgress(received, total));
        }
        catch (ApiException) { throw; }
        catch (TaskCanceledException) { throw new ApiException("下载失败：请求超时"); }
        catch (HttpRequestException ex) { throw new ApiException("下载失败：" + ex.Message); }
    }

    // ---------------- Netdisk ----------------

    private static NetdiskItem ParseNetdiskItem(JObject o) => new()
    {
        Path = o.Value<string>("path") ?? "",
        Name = o.Value<string>("name") ?? "",
        IsDir = o.Value<bool?>("isDir") ?? false,
        Size = o.Value<long?>("size") ?? 0,
        MTime = o.Value<long?>("mtime"),
        UpdateTime = o.Value<string>("updateTime"),
    };

    public async Task<List<NetdiskItem>> GetNetdiskListAsync(string? dir = null, CancellationToken ct = default)
    {
        var query = "dir=" + Uri.EscapeDataString(dir ?? "");
        var root = await GetJsonAsync("netdisk/list", query, ct).ConfigureAwait(false);
        var result = new List<NetdiskItem>();
        foreach (var token in root["data"] as JArray ?? new JArray())
        {
            if (token is JObject o) result.Add(ParseNetdiskItem(o));
        }
        return result;
    }

    public async Task<NetdiskItem?> GetNetdiskStatAsync(string path, CancellationToken ct = default)
    {
        var query = "path=" + Uri.EscapeDataString(path ?? "");
        var root = await GetJsonAsync("netdisk/stat", query, ct).ConfigureAwait(false);
        return root["data"] is JObject o ? ParseNetdiskItem(o) : null;
    }

    public async Task<NetdiskItem> CreateNetdiskFolderAsync(string? dir, string name, CancellationToken ct = default)
    {
        var root = await PostJsonAsync("netdisk/mkdir", new JObject
        {
            ["dir"] = dir ?? "",
            ["name"] = name ?? "",
        }, null, ct).ConfigureAwait(false);
        return ParseNetdiskItem(root["data"] as JObject ?? new JObject());
    }

    public async Task<NetdiskItem> RenameNetdiskAsync(string path, string newName, CancellationToken ct = default)
    {
        var root = await PostJsonAsync("netdisk/rename", new JObject
        {
            ["path"] = path ?? "",
            ["name"] = newName ?? "",
        }, null, ct).ConfigureAwait(false);
        return ParseNetdiskItem(root["data"] as JObject ?? new JObject());
    }

    public async Task<int> DeleteNetdiskAsync(IEnumerable<string> paths, CancellationToken ct = default)
    {
        var array = new JArray();
        foreach (var path in paths) array.Add(path);
        var root = await PostJsonAsync("netdisk/delete", new JObject { ["paths"] = array }, null, ct).ConfigureAwait(false);
        return (root["data"] as JObject)?.Value<int?>("deleted") ?? 0;
    }

    public async Task<NetdiskItem> UploadNetdiskFileAsync(
        string? dir,
        string filePath,
        IProgress<UploadProgress>? progress = null,
        CancellationToken ct = default,
        bool overwrite = false,
        string? uploadName = null)
    {
        var fileName = string.IsNullOrWhiteSpace(uploadName) ? Path.GetFileName(filePath) : uploadName!.Trim();
        var info = new FileInfo(filePath);
        if (!info.Exists) throw new ApiException("待上传文件不存在");
        if (info.Length <= 0) throw new ApiException("不能上传空文件");
        var size = info.Length;
        var prepareRoot = await PostJsonAsync("netdisk/upload/prepare", new JObject
        {
            ["dir"] = dir ?? "",
            ["filename"] = fileName,
            ["size"] = size,
            ["overwrite"] = overwrite,
        }, null, ct).ConfigureAwait(false);
        var prepared = prepareRoot["data"] as JObject ?? throw new ApiException("创建上传会话失败");
        var uploadId = prepared.Value<string>("uploadId") ?? "";
        if (string.IsNullOrWhiteSpace(uploadId)) throw new ApiException("上传会话标识为空");
        var chunkSize = prepared.Value<long?>("chunkSize") is > 0 ? prepared.Value<long>("chunkSize") : 4L * 1024 * 1024;
        var totalChunks = (int)Math.Max(1, Math.Ceiling(size / (double)chunkSize));
        long uploaded = 0;
        try
        {
            using var stream = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
            for (var index = 0; index < totalChunks; index++)
            {
                var start = index * chunkSize;
                var length = (int)Math.Min(chunkSize, size - start);
                stream.Seek(start, SeekOrigin.Begin);
                var bytes = new byte[length];
                await ReadExactAsync(stream, bytes, ct).ConfigureAwait(false);
                using var request = NewRequest(
                    HttpMethod.Post,
                    "netdisk/upload/chunk",
                    "uploadId=" + Uri.EscapeDataString(uploadId) + "&index=" + index);
                var content = new ByteArrayContent(bytes);
                content.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
                request.Content = content;
                await SendForJsonAsync(request, ct, _uploadHttp).ConfigureAwait(false);
                uploaded += length;
                progress?.Report(new UploadProgress(uploaded, size));
            }
        }
        catch
        {
            try
            {
                await PostJsonAsync("netdisk/upload/abort", new JObject { ["uploadId"] = uploadId }, null, CancellationToken.None).ConfigureAwait(false);
            }
            catch
            {
                /* 忽略清理失败 */
            }
            throw;
        }
        var completeRoot = await PostJsonAsync("netdisk/upload/complete", new JObject { ["uploadId"] = uploadId }, null, ct).ConfigureAwait(false);
        progress?.Report(new UploadProgress(size, size));
        return ParseNetdiskItem(completeRoot["data"] as JObject ?? new JObject());
    }

    public async Task<long> DownloadNetdiskToFileAsync(
        string path,
        string targetPath,
        IProgress<DownloadProgress>? progress = null,
        CancellationToken ct = default)
    {
        var query = "path=" + Uri.EscapeDataString(path ?? "");
        using var request = NewRequest(HttpMethod.Get, "netdisk/download", query);
        var dir = Path.GetDirectoryName(targetPath);
        if (!string.IsNullOrWhiteSpace(dir)) Directory.CreateDirectory(dir!);
        try
        {
            using var response = await _downloadHttp.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct).ConfigureAwait(false);
            if (response.StatusCode == HttpStatusCode.Unauthorized) throw new UnauthorizedException();
            if (!response.IsSuccessStatusCode)
            {
                throw new ApiException($"下载失败（HTTP {(int)response.StatusCode}）");
            }
            var total = response.Content.Headers.ContentLength is > 0 ? response.Content.Headers.ContentLength : null;
            using var input = await response.Content.ReadAsStreamAsync().ConfigureAwait(false);
            using var output = new FileStream(targetPath, FileMode.Create, FileAccess.Write, FileShare.None);
            var buffer = new byte[64 * 1024];
            long received = 0;
            long lastReport = 0;
            var watch = System.Diagnostics.Stopwatch.StartNew();
            progress?.Report(new DownloadProgress(0, total));
            while (true)
            {
                var read = await input.ReadAsync(buffer, 0, buffer.Length, ct).ConfigureAwait(false);
                if (read <= 0) break;
                await output.WriteAsync(buffer, 0, read, ct).ConfigureAwait(false);
                received += read;
                if (watch.ElapsedMilliseconds - lastReport >= 100)
                {
                    lastReport = watch.ElapsedMilliseconds;
                    progress?.Report(new DownloadProgress(received, total));
                }
            }
            await output.FlushAsync(ct).ConfigureAwait(false);
            progress?.Report(new DownloadProgress(received, total));
            return received;
        }
        catch (UnauthorizedException)
        {
            TryDelete(targetPath);
            throw;
        }
        catch (ApiException)
        {
            TryDelete(targetPath);
            throw;
        }
        catch (TaskCanceledException)
        {
            TryDelete(targetPath);
            throw new ApiException("下载失败：请求超时");
        }
        catch (HttpRequestException ex)
        {
            TryDelete(targetPath);
            throw new ApiException("下载失败：" + ex.Message);
        }
    }

    // ---------------- ZSXQ ----------------

    public async Task<List<ZsxqTopicItem>> GetZsxqTopicsAsync(int page = 1, int size = 20, string? keyword = null, bool ownerOnly = false, string? columnId = null, CancellationToken ct = default)
    {
        var body = new JObject();
        if (!string.IsNullOrWhiteSpace(keyword)) body["keyword"] = keyword!.Trim();
        if (ownerOnly) body["ownerOnly"] = true;
        if (!string.IsNullOrWhiteSpace(columnId)) body["columnId"] = columnId!.Trim();
        var query = "page=" + page + "&size=" + size;
        var root = await PostJsonAsync("zsxq/page", body, query, ct).ConfigureAwait(false);
        var content = (root["data"] as JObject)?["content"] as JArray;
        var list = new List<ZsxqTopicItem>();
        if (content == null) return list;
        foreach (var o in content.OfType<JObject>())
        {
            list.Add(ParseZsxqTopic(o));
        }
        return list;
    }

    public async Task<List<ZsxqColumnItem>> GetZsxqColumnsAsync(CancellationToken ct = default)
    {
        var root = await GetJsonAsync("zsxq/columns", null, ct).ConfigureAwait(false);
        var arr = root["data"] as JArray;
        var list = new List<ZsxqColumnItem>();
        if (arr == null) return list;
        foreach (var o in arr.OfType<JObject>())
        {
            list.Add(new ZsxqColumnItem
            {
                Id = o.Value<string>("id") ?? "",
                ColumnId = o.Value<string>("columnId") ?? "",
                GroupId = o.Value<string>("groupId"),
                Name = BlankTo(o.Value<string>("name"), o.Value<string>("columnId") ?? ""),
                Description = o.Value<string>("description"),
                TopicsCount = o.Value<int?>("topicsCount") ?? 0,
                CoverUrl = o.Value<string>("coverUrl"),
            });
        }
        return list;
    }

    public async Task<List<ZsxqColumnTocItem>> GetZsxqColumnTocAsync(string columnId, CancellationToken ct = default)
    {
        var root = await GetJsonAsync("zsxq/column/" + Uri.EscapeDataString(columnId ?? "") + "/toc", null, ct).ConfigureAwait(false);
        var arr = root["data"] as JArray;
        var list = new List<ZsxqColumnTocItem>();
        if (arr == null) return list;
        foreach (var o in arr.OfType<JObject>())
        {
            list.Add(new ZsxqColumnTocItem
            {
                Id = o.Value<string>("id") ?? "",
                Title = o.Value<string>("title"),
                SourceCreateTime = o.Value<string>("sourceCreateTime"),
            });
        }
        return list;
    }

    public async Task<ZsxqTopicItem?> GetZsxqTopicInfoAsync(string topicRowId, CancellationToken ct = default)
    {
        var root = await GetJsonAsync("zsxq/info/" + Uri.EscapeDataString(topicRowId ?? ""), null, ct).ConfigureAwait(false);
        var o = root["data"] as JObject;
        if (o == null) return null;
        return ParseZsxqTopic(o);
    }

    private static ZsxqTopicItem ParseZsxqTopic(JObject o)
    {
        return new ZsxqTopicItem
        {
            Id = o.Value<string>("id") ?? "",
            TopicId = o.Value<string>("topicId") ?? "",
            GroupId = o.Value<string>("groupId"),
            Author = o.Value<string>("author"),
            Digest = o.Value<string>("digest"),
            ArticleTitle = o.Value<string>("articleTitle"),
            ArticleContent = o.Value<string>("articleContent"),
            SourceCreateTime = o.Value<string>("sourceCreateTime"),
            Type = o.Value<string>("type"),
            Images = o.Value<string>("images"),
        };
    }

    private static string BlankTo(string? value, string fallback) =>
        string.IsNullOrWhiteSpace(value) ? fallback : value!;
}

public sealed class DownloadProgress
{
    public DownloadProgress(long bytesReceived, long? totalBytes)
    {
        BytesReceived = Math.Max(0, bytesReceived);
        TotalBytes = totalBytes is > 0 ? totalBytes : null;
    }

    public long BytesReceived { get; }

    public long? TotalBytes { get; }

    public double? Percent => TotalBytes is { } total
        ? Math.Min(100.0, BytesReceived * 100.0 / total)
        : null;
}

public sealed class UploadProgress
{
    public UploadProgress(long bytesSent, long? totalBytes)
    {
        BytesSent = Math.Max(0, bytesSent);
        TotalBytes = totalBytes is > 0 ? totalBytes : null;
    }

    public long BytesSent { get; }

    public long? TotalBytes { get; }

    public double? Percent => TotalBytes is { } total
        ? Math.Min(100.0, BytesSent * 100.0 / total)
        : null;
}
