using System.Net.Http;
using System.Net;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace JtWorkbench.Core;

public sealed class JtApiClient
{
    private readonly HttpClient _http;
    private readonly HttpClient _downloadHttp;
    private readonly HttpClient _uploadHttp;
    private readonly HttpClient _baiduHttp;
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
        _baiduHttp = new HttpClient(handler)
        {
            Timeout = TimeSpan.FromMinutes(30),
        };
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

    public async Task<byte[]> GetCoverBytesAsync(string? coverUrl, CancellationToken ct = default)
    {
        var raw = (coverUrl ?? "").Trim();
        if (raw.Length == 0) return Array.Empty<byte>();
        string resolved;
        if (raw.StartsWith("http://", StringComparison.OrdinalIgnoreCase) ||
            raw.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
        {
            resolved = raw.IndexOf("douban", StringComparison.OrdinalIgnoreCase) >= 0 &&
                       raw.IndexOf("/book/cover/proxy", StringComparison.OrdinalIgnoreCase) < 0
                ? BuildUrl("book/cover/proxy", "url=" + Uri.EscapeDataString(raw))
                : raw;
        }
        else if (raw.StartsWith("/api/", StringComparison.OrdinalIgnoreCase)) resolved = _baseUrl + raw;
        else if (raw.StartsWith("/")) resolved = _baseUrl + "/api" + raw;
        else resolved = _baseUrl + "/api/" + raw.TrimStart('/');

        using var request = new HttpRequestMessage(HttpMethod.Get, resolved);
        var baseHost = new Uri(_baseUrl).Host;
        var requestHost = new Uri(resolved).Host;
        if (!string.IsNullOrWhiteSpace(SessionToken) &&
            string.Equals(baseHost, requestHost, StringComparison.OrdinalIgnoreCase))
        {
            request.Headers.TryAddWithoutValidation("Cookie", "JSESSIONID=" + SessionToken);
        }
        using var response = await _http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct).ConfigureAwait(false);
        if (response.StatusCode == HttpStatusCode.Unauthorized) throw new UnauthorizedException();
        if (!response.IsSuccessStatusCode) return Array.Empty<byte>();
        return await response.Content.ReadAsByteArrayAsync().ConfigureAwait(false);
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
        Author = o.Value<string>("author"),
        Status = o.Value<string>("status"),
        Progress = o.Value<int?>("progress") ?? 0,
        Category = o.Value<string>("category"),
        CoverUrl = o.Value<string>("coverUrl"),
        Format = o.Value<string>("format"),
        Filename = o.Value<string>("filename"),
        Size = o.Value<long?>("size"),
        LastReadAt = o.Value<long?>("lastReadAt"),
        UpdateTime = o.Value<string>("updateTime"),
        Version = o.Value<string>("version"),
    };

    // ---------------- Music ----------------

    public async Task<List<MusicItem>> GetMusicAsync(string? keyword = null, CancellationToken ct = default)
    {
        var body = new JObject();
        if (!string.IsNullOrWhiteSpace(keyword)) body["keyword"] = keyword!.Trim();
        var root = await PostJsonAsync("music/page", body, "page=1&size=200&order=recent", ct).ConfigureAwait(false);
        var arr = (root["data"] as JObject)?["content"] as JArray ?? new JArray();
        var list = new List<MusicItem>();
        foreach (var token in arr)
        {
            if (token is JObject o) list.Add(ParseMusic(o));
        }
        return list;
    }

    /// <summary>
    /// 打开在线播放流：HEAD 获取长度后返回按 HTTP Range 按需读取的只读流，不下载完整音频到本地。
    /// </summary>
    public async Task<Stream> OpenMusicStreamAsync(string musicId, CancellationToken ct = default)
    {
        var path = "music/stream/" + Uri.EscapeDataString(musicId);
        using var request = NewRequest(HttpMethod.Head, path);
        using var response = await _http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct).ConfigureAwait(false);
        if (response.StatusCode == HttpStatusCode.Unauthorized) throw new UnauthorizedException();
        if (!response.IsSuccessStatusCode)
        {
            throw new ApiException($"加载音乐流失败（HTTP {(int)response.StatusCode}）");
        }
        var length = response.Content.Headers.ContentLength ?? 0;
        if (length <= 0)
        {
            throw new ApiException("加载音乐流失败：响应缺少文件大小");
        }
        return new HttpRangeStream(length, () => NewRequest(HttpMethod.Get, path), _downloadHttp);
    }

    public async Task<DownloadedMusic> DownloadMusicToFileAsync(
        string musicId,
        string targetPath,
        IProgress<DownloadProgress>? progress = null,
        CancellationToken ct = default)
    {
        JObject? ticket = null;
        try
        {
            var ticketRoot = await PostJsonAsync("music/download/ticket", new JObject { ["id"] = musicId }, null, ct).ConfigureAwait(false);
            var ticketData = ticketRoot["data"] as JObject;
            if (ticketData?.Value<bool?>("supported") == true) ticket = ticketData;
        }
        catch (ApiException)
        {
            ticket = null;
        }
        if (ticket != null)
        {
            return await DownloadMusicDirectToFileAsync(ticket, targetPath, progress, ct).ConfigureAwait(false);
        }
        try
        {
            using var request = NewRequest(HttpMethod.Get, "music/file/" + Uri.EscapeDataString(musicId));
            using var response = await _downloadHttp.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct).ConfigureAwait(false);
            if (response.StatusCode == HttpStatusCode.Unauthorized) throw new UnauthorizedException();
            if (!response.IsSuccessStatusCode) throw new ApiException($"下载音乐失败（HTTP {(int)response.StatusCode}）");
            string? version = null;
            if (response.Headers.TryGetValues("X-Music-Version", out var versions))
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
            return new DownloadedMusic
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
            throw new ApiException("下载音乐失败：请求超时");
        }
        catch (HttpRequestException ex)
        {
            TryDelete(targetPath);
            throw new ApiException("下载音乐失败：" + ex.Message);
        }
        catch
        {
            TryDelete(targetPath);
            throw;
        }
    }

    private static MusicItem ParseMusic(JObject o) => new MusicItem
    {
        Id = o.Value<string>("id") ?? "",
        Title = BlankTo(o.Value<string>("title"), "未命名音乐"),
        Artist = o.Value<string>("artist"),
        Album = o.Value<string>("album"),
        Duration = o.Value<int?>("duration"),
        Format = o.Value<string>("format"),
        Filename = o.Value<string>("filename"),
        Size = o.Value<long?>("size"),
        UpdateTime = o.Value<string>("updateTime"),
        Version = o.Value<string>("version"),
        HasLrc = o.Value<bool?>("hasLrc") ?? false,
        LrcFilename = o.Value<string>("lrcFilename"),
        LrcSize = o.Value<long?>("lrcSize"),
        LrcVersion = o.Value<string>("lrcVersion"),
    };

    public async Task<string?> DownloadMusicLrcAsync(string musicId, CancellationToken ct = default)
    {
        using var request = NewRequest(HttpMethod.Get, "music/lrc/" + Uri.EscapeDataString(musicId));
        using var response = await _http.SendAsync(request, ct).ConfigureAwait(false);
        if (response.StatusCode == HttpStatusCode.Unauthorized) throw new UnauthorizedException();
        if (response.StatusCode == HttpStatusCode.NotFound) return null;
        var raw = await response.Content.ReadAsStringAsync().ConfigureAwait(false);
        if (!response.IsSuccessStatusCode) throw new ApiException($"下载歌词失败（HTTP {(int)response.StatusCode}）");
        return string.IsNullOrWhiteSpace(raw) ? null : raw;
    }

    public async Task<LyricUploadResult> UploadMusicLyricsBatchAsync(IEnumerable<string> filePaths, CancellationToken ct = default)
    {
        var paths = new List<string>();
        foreach (var path in filePaths) paths.Add(path);
        if (paths.Count == 0) return new LyricUploadResult();
        using var content = new MultipartFormDataContent();
        foreach (var path in paths)
        {
            var part = new ByteArrayContent(File.ReadAllBytes(path));
            part.Headers.ContentType = new MediaTypeHeaderValue("text/plain");
            content.Add(part, "files", Path.GetFileName(path));
        }
        using var request = NewRequest(HttpMethod.Post, "music/lrc/batch-upload");
        request.Content = content;
        var root = await SendForJsonAsync(request, ct, _uploadHttp).ConfigureAwait(false);
        var data = root["data"] as JObject ?? throw new ApiException("上传歌词失败");
        var result = new LyricUploadResult
        {
            Total = data.Value<int?>("total") ?? paths.Count,
            Success = data.Value<int?>("success") ?? 0,
        };
        if (data["failed"] is JArray failed)
        {
            foreach (var token in failed)
            {
                if (token is not JObject item) continue;
                result.Failures.Add(new LyricUploadFailure
                {
                    Filename = item.Value<string>("filename") ?? "",
                    Message = item.Value<string>("message") ?? "",
                });
            }
        }
        return result;
    }

    private static MusicAutoResult ParseMusicAutoResult(JObject root)
    {
        var data = root["data"] as JObject ?? throw new ApiException("自动处理音乐失败");
        var result = new MusicAutoResult
        {
            Total = data.Value<int?>("total") ?? 0,
            Success = data.Value<int?>("success") ?? 0,
            Skipped = data.Value<int?>("skipped") ?? 0,
            Failed = data.Value<int?>("failed") ?? 0,
        };
        if (data["results"] is JArray results)
        {
            foreach (var token in results)
            {
                if (token is not JObject item) continue;
                if (item.Value<bool?>("ok") == true) continue;
                var title = item.Value<string>("title");
                var artist = item.Value<string>("artist");
                var label = !string.IsNullOrWhiteSpace(artist) ? artist + " - " + (title ?? "") : (title ?? item.Value<string>("id") ?? "");
                result.Failures.Add(new MusicAutoFailure
                {
                    Id = item.Value<string>("id") ?? "",
                    Title = label,
                    Message = item.Value<string>("message") ?? "处理失败",
                });
            }
            if (result.Failed == 0 && result.Failures.Count > 0) result.Failed = result.Failures.Count;
        }
        if (data["item"] is JObject updated)
        {
            result.UpdatedItem = ParseMusic(updated);
        }
        return result;
    }

    public async Task<MusicAutoResult> AutoMusicLyricsAsync(string? musicId = null, bool overwrite = false, CancellationToken ct = default)
    {
        var body = new JObject { ["overwrite"] = overwrite };
        if (!string.IsNullOrWhiteSpace(musicId)) body["id"] = musicId;
        var root = await PostJsonAsync("music/lrc/auto", body, null, ct).ConfigureAwait(false);
        return ParseMusicAutoResult(root);
    }

    public async Task<MusicAutoResult> AutoMusicMetadataAsync(string? musicId = null, bool overwrite = false, CancellationToken ct = default)
    {
        var body = new JObject
        {
            ["overwrite"] = overwrite,
            ["writeLyrics"] = true,
        };
        if (!string.IsNullOrWhiteSpace(musicId)) body["id"] = musicId;
        var root = await PostJsonAsync("music/metadata/auto", body, null, ct).ConfigureAwait(false);
        return ParseMusicAutoResult(root);
    }

    private static readonly HashSet<string> AudioExtensions = new(StringComparer.OrdinalIgnoreCase)
    {
        "mp3", "flac", "wav", "m4a", "aac", "ogg", "opus", "wma", "ape", "aif", "aiff",
    };

    private static readonly Dictionary<string, string> AudioMimeTypes = new(StringComparer.OrdinalIgnoreCase)
    {
        ["mp3"] = "audio/mpeg",
        ["flac"] = "audio/flac",
        ["wav"] = "audio/wav",
        ["m4a"] = "audio/mp4",
        ["aac"] = "audio/aac",
        ["ogg"] = "audio/ogg",
        ["opus"] = "audio/ogg",
        ["wma"] = "audio/x-ms-wma",
        ["ape"] = "audio/x-ape",
        ["aif"] = "audio/aiff",
        ["aiff"] = "audio/aiff",
    };

    private static string AudioExtension(string fileName)
    {
        var ext = Path.GetExtension(fileName ?? "").TrimStart('.').ToLowerInvariant();
        if (string.IsNullOrWhiteSpace(ext) || !AudioExtensions.Contains(ext))
        {
            throw new ApiException("仅支持常见音频格式（MP3/FLAC/WAV/M4A/AAC/OGG/OPUS/WMA/APE/AIFF）");
        }
        return ext;
    }

    private static string AudioContentType(string fileName)
    {
        var ext = AudioExtension(fileName);
        return AudioMimeTypes.TryGetValue(ext, out var mime) ? mime : "application/octet-stream";
    }

    private static string SafeAsciiFileName(string fileName, string fallbackExt)
    {
        var ext = Path.GetExtension(fileName ?? "").TrimStart('.').ToLowerInvariant();
        if (string.IsNullOrWhiteSpace(ext) || !ext.All(ch => char.IsLetterOrDigit(ch))) ext = fallbackExt;
        var stem = Path.GetFileNameWithoutExtension(fileName ?? "");
        var safeStem = new string(stem.Select(ch => ch < 128 && ch >= 32 && ch != '"' && ch != '\\' ? ch : '_').ToArray());
        if (string.IsNullOrWhiteSpace(safeStem)) safeStem = "music";
        if (safeStem.Length > 80) safeStem = safeStem.Substring(0, 80);
        return safeStem + "." + ext;
    }

    /// <summary>
    /// 上传本地音频文件到音乐库：优先走框架 SysFile 直传（S3 大文件自动分片），
    /// 本地存储或不支持直传时回退到代理上传，再通过 music/import 登记。
    /// </summary>
    public async Task<MusicItem> UploadMusicFileAsync(
        string filePath,
        IProgress<UploadProgress>? progress = null,
        CancellationToken ct = default)
    {
        var fileName = Path.GetFileName(filePath ?? "");
        AudioExtension(fileName);
        var info = new FileInfo(filePath ?? "");
        if (!info.Exists) throw new ApiException("音频文件不存在");
        if (info.Length <= 0) throw new ApiException("音频文件为空");
        return await UploadMusicCoreAsync(fileName, info.Length, () => File.OpenRead(filePath!), progress, ct).ConfigureAwait(false);
    }

    public async Task<MusicItem> UploadMusicAsync(
        string fileName,
        byte[] bytes,
        IProgress<UploadProgress>? progress = null,
        CancellationToken ct = default)
    {
        AudioExtension(fileName);
        if (bytes == null || bytes.Length == 0) throw new ApiException("音频文件为空");
        return await UploadMusicCoreAsync(fileName, bytes.Length, () => new MemoryStream(bytes, false), progress, ct).ConfigureAwait(false);
    }

    private async Task<MusicItem> UploadMusicCoreAsync(
        string fileName,
        long size,
        Func<Stream> openStream,
        IProgress<UploadProgress>? progress,
        CancellationToken ct)
    {
        var directMusic = await PrepareMusicDirectUploadAsync(fileName, size, ct).ConfigureAwait(false);
        if (directMusic != null)
        {
            try
            {
                return await UploadMusicByDirectBaiduAsync(fileName, size, openStream, directMusic, progress, ct).ConfigureAwait(false);
            }
            catch (UnauthorizedException)
            {
                throw;
            }
            catch
            {
                return await UploadMusicByServerSessionAsync(fileName, size, openStream, progress, ct).ConfigureAwait(false);
            }
        }
        var contentType = AudioContentType(fileName);
        string? objectName = null;
        var info = await PrepareDirectUploadAsync(fileName, size, contentType, ct).ConfigureAwait(false);
        if (info != null && info.Value<bool?>("supported") == true)
        {
            var mode = info.Value<string>("mode");
            try
            {
                objectName = string.Equals(mode, "multipart", StringComparison.OrdinalIgnoreCase)
                    ? await UploadMultipartDirectAsync(info, size, contentType, openStream, progress, ct).ConfigureAwait(false)
                    : await UploadPutDirectAsync(info, size, contentType, openStream, progress, ct).ConfigureAwait(false);
            }
            catch (DirectUploadException)
            {
                objectName = null;
            }
        }
        if (string.IsNullOrWhiteSpace(objectName))
        {
            objectName = await UploadMusicByProxyAsync(fileName, size, contentType, openStream, progress, ct).ConfigureAwait(false);
        }
        var root = await PostJsonAsync("music/import", new JObject
        {
            ["objectName"] = objectName,
            ["filename"] = fileName,
        }, null, ct).ConfigureAwait(false);
        var data = root["data"] as JObject ?? throw new ApiException("保存音乐失败");
        progress?.Report(new UploadProgress(size, size));
        return ParseMusic(data);
    }

    private static string BaiduUrl(string baseUrl, Dictionary<string, string> query)
    {
        var sb = new StringBuilder(baseUrl);
        var first = true;
        foreach (var pair in query)
        {
            sb.Append(first ? '?' : '&');
            first = false;
            sb.Append(Uri.EscapeDataString(pair.Key)).Append('=').Append(Uri.EscapeDataString(pair.Value ?? ""));
        }
        return sb.ToString();
    }

    private static string Md5Hex(byte[] data, int length)
    {
        using var md5 = MD5.Create();
        return BitConverter.ToString(md5.ComputeHash(data, 0, length)).Replace("-", "").ToLowerInvariant();
    }

    private static async Task ReadExactCountAsync(Stream stream, byte[] buffer, int count, CancellationToken ct)
    {
        var offset = 0;
        while (offset < count)
        {
            var read = await stream.ReadAsync(buffer, offset, count - offset, ct).ConfigureAwait(false);
            if (read <= 0) throw new ApiException("读取待上传文件失败");
            offset += read;
        }
    }

    private static async Task<byte[]> ReadStreamRangeAsync(Func<Stream> openStream, long offset, int length, CancellationToken ct)
    {
        var buffer = new byte[length];
        using var stream = openStream();
        if (offset > 0)
        {
            if (stream.CanSeek)
            {
                stream.Seek(offset, SeekOrigin.Begin);
            }
            else
            {
                var skip = new byte[64 * 1024];
                var remaining = offset;
                while (remaining > 0)
                {
                    var read = await stream.ReadAsync(skip, 0, (int)Math.Min(skip.Length, remaining), ct).ConfigureAwait(false);
                    if (read <= 0) throw new ApiException("读取待上传文件失败");
                    remaining -= read;
                }
            }
        }
        await ReadExactCountAsync(stream, buffer, length, ct).ConfigureAwait(false);
        return buffer;
    }

    private async Task<JObject> SendBaiduJsonAsync(HttpRequestMessage request, string what, CancellationToken ct, params int[] allowErrnos)
    {
        try
        {
            using var response = await _baiduHttp.SendAsync(request, ct).ConfigureAwait(false);
            var raw = await response.Content.ReadAsStringAsync().ConfigureAwait(false);
            JObject json;
            try
            {
                json = JObject.Parse(raw);
            }
            catch (Exception)
            {
                throw new ApiException($"百度网盘返回异常（HTTP {(int)response.StatusCode}）");
            }
            var errno = json.Value<int?>("errno") ?? json.Value<int?>("error_code") ?? 0;
            if ((int)response.StatusCode == 401 || errno == -6 || errno == 110 || errno == 20016 || errno == 20017 || errno == 31045)
            {
                throw new BaiduAuthException();
            }
            if (!response.IsSuccessStatusCode)
            {
                var msg = json.Value<string>("errmsg") ?? json.Value<string>("error_msg") ?? json.Value<string>("error_description");
                throw new ApiException(string.IsNullOrWhiteSpace(msg) ? $"百度网盘请求失败（HTTP {(int)response.StatusCode}）" : msg!);
            }
            if (errno != 0 && Array.IndexOf(allowErrnos, errno) < 0)
            {
                var msg = json.Value<string>("errmsg") ?? json.Value<string>("error_msg");
                throw new ApiException($"{what}失败（错误码 {errno}）" + (string.IsNullOrWhiteSpace(msg) ? "" : "：" + msg));
            }
            return json;
        }
        catch (BaiduAuthException)
        {
            throw;
        }
        catch (ApiException)
        {
            throw;
        }
        catch (TaskCanceledException)
        {
            throw new ApiException($"{what}失败：请求超时");
        }
        catch (HttpRequestException ex)
        {
            throw new ApiException($"{what}失败：" + ex.Message);
        }
    }

    private async Task<JObject> BaiduFormPostAsync(string url, string what, Dictionary<string, string> fields, CancellationToken ct, params int[] allowErrnos)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, url);
        request.Headers.TryAddWithoutValidation("User-Agent", "pan.baidu.com");
        request.Content = new FormUrlEncodedContent(fields);
        return await SendBaiduJsonAsync(request, what, ct, allowErrnos).ConfigureAwait(false);
    }

    private async Task<JObject> BaiduGetAsync(string url, string what, CancellationToken ct, params int[] allowErrnos)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, url);
        request.Headers.TryAddWithoutValidation("User-Agent", "pan.baidu.com");
        return await SendBaiduJsonAsync(request, what, ct, allowErrnos).ConfigureAwait(false);
    }

    private async Task<JObject?> PrepareMusicDirectUploadAsync(string fileName, long size, CancellationToken ct)
    {
        try
        {
            var root = await PostJsonAsync("music/upload/direct/prepare", new JObject
            {
                ["filename"] = fileName,
                ["size"] = size,
            }, null, ct).ConfigureAwait(false);
            var data = root["data"] as JObject;
            return data?.Value<bool?>("supported") == true ? data : null;
        }
        catch (ApiException ex) when (ex.Code == 404 || ex.Code == 405)
        {
            return null;
        }
    }

    private async Task<MusicItem> UploadMusicByDirectBaiduAsync(
        string fileName,
        long size,
        Func<Stream> openStream,
        JObject info,
        IProgress<UploadProgress>? progress,
        CancellationToken ct)
    {
        var uploadId = info.Value<string>("uploadId") ?? "";
        if (string.IsNullOrWhiteSpace(uploadId)) throw new ApiException("直连上传会话无效");
        var authRetried = false;
        while (true)
        {
            try
            {
                await UploadToBaiduDirectAsync(size, openStream, info, progress, ct).ConfigureAwait(false);
                break;
            }
            catch (BaiduAuthException)
            {
                if (authRetried) throw new ApiException("百度网盘授权已失效");
                authRetried = true;
                var tokenRoot = await PostJsonAsync("music/baidu/token", new JObject(), null, ct).ConfigureAwait(false);
                var token = (tokenRoot["data"] as JObject)?.Value<string>("accessToken");
                if (string.IsNullOrWhiteSpace(token)) throw new ApiException("百度网盘授权已失效");
                info["accessToken"] = token;
            }
        }
        var completeRoot = await PostJsonAsync("music/upload/direct/complete", new JObject { ["uploadId"] = uploadId }, null, ct).ConfigureAwait(false);
        var data = completeRoot["data"] as JObject ?? throw new ApiException("保存音乐失败");
        progress?.Report(new UploadProgress(size, size));
        return ParseMusic(data);
    }

    private async Task UploadToBaiduDirectAsync(
        long size,
        Func<Stream> openStream,
        JObject info,
        IProgress<UploadProgress>? progress,
        CancellationToken ct)
    {
        var remotePath = info.Value<string>("remotePath") ?? "";
        var token = info.Value<string>("accessToken") ?? "";
        if (string.IsNullOrWhiteSpace(remotePath) || string.IsNullOrWhiteSpace(token)) throw new ApiException("直连上传参数不完整");
        var blockSize = info.Value<long?>("chunkSize") is > 0 ? info.Value<long>("chunkSize") : 4L * 1024 * 1024;
        var totalChunks = (int)Math.Max(1, Math.Ceiling(size / (double)blockSize));
        var md5s = new List<string>(totalChunks);
        var hashBuffer = new byte[(int)blockSize];
        using (var hashStream = openStream())
        {
            for (var index = 0; index < totalChunks; index++)
            {
                var length = (int)Math.Min(blockSize, size - index * blockSize);
                await ReadExactCountAsync(hashStream, hashBuffer, length, ct).ConfigureAwait(false);
                md5s.Add(Md5Hex(hashBuffer, length));
            }
        }
        var blockListArray = new JArray();
        foreach (var md5 in md5s) blockListArray.Add(md5);
        var blockListJson = blockListArray.ToString(Formatting.None);
        var pre = await BaiduFormPostAsync(
            BaiduUrl("https://pan.baidu.com/rest/2.0/xpan/file", new Dictionary<string, string>
            {
                ["method"] = "precreate",
                ["access_token"] = token,
            }),
            "预上传",
            new Dictionary<string, string>
            {
                ["path"] = remotePath,
                ["size"] = size.ToString(),
                ["isdir"] = "0",
                ["block_list"] = blockListJson,
                ["autoinit"] = "1",
                ["rtype"] = "3",
            },
            ct).ConfigureAwait(false);
        var uploadId = pre.Value<string>("uploadid") ?? "";
        if (string.IsNullOrWhiteSpace(uploadId)) throw new ApiException("百度网盘预上传未返回 uploadid");
        var needed = new List<int>();
        if (pre["block_list"] is JArray neededArray)
        {
            foreach (var tokenItem in neededArray)
            {
                var value = tokenItem.Value<int?>() ?? -1;
                if (value >= 0 && value < totalChunks) needed.Add(value);
            }
        }
        else
        {
            for (var index = 0; index < totalChunks; index++) needed.Add(index);
        }
        if (needed.Count > 0)
        {
            var located = await BaiduGetAsync(
                BaiduUrl("https://d.pcs.baidu.com/rest/2.0/pcs/file", new Dictionary<string, string>
                {
                    ["method"] = "locateupload",
                    ["appid"] = "250528",
                    ["access_token"] = token,
                    ["path"] = remotePath,
                    ["uploadid"] = uploadId,
                    ["upload_version"] = "2.0",
                }),
                "获取上传域名",
                ct).ConfigureAwait(false);
            string? uploadHost = null;
            if (located["servers"] is JArray servers)
            {
                foreach (var serverToken in servers)
                {
                    if (serverToken is not JObject serverObj) continue;
                    var server = (serverObj.Value<string>("server") ?? "").Trim().TrimEnd('/');
                    if (server.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
                    {
                        uploadHost = server;
                        break;
                    }
                }
            }
            if (string.IsNullOrWhiteSpace(uploadHost))
            {
                var rawHost = (located.Value<string>("host") ?? "").Trim().TrimEnd('/');
                if (!string.IsNullOrWhiteSpace(rawHost))
                {
                    uploadHost = rawHost.StartsWith("https://", StringComparison.OrdinalIgnoreCase) ? rawHost : "https://" + rawHost;
                }
            }
            if (string.IsNullOrWhiteSpace(uploadHost)) throw new ApiException("百度网盘未返回可用的上传域名");
            long uploaded = 0;
            foreach (var index in needed)
            {
                var start = index * blockSize;
                var length = (int)Math.Min(blockSize, size - start);
                var partBytes = await ReadStreamRangeAsync(openStream, start, length, ct).ConfigureAwait(false);
                using var content = new MultipartFormDataContent();
                var partContent = new ByteArrayContent(partBytes);
                partContent.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
                content.Add(partContent, "file", $"part_{index}");
                using var request = new HttpRequestMessage(HttpMethod.Post, BaiduUrl($"{uploadHost}/rest/2.0/pcs/superfile2", new Dictionary<string, string>
                {
                    ["method"] = "upload",
                    ["type"] = "tmpfile",
                    ["access_token"] = token,
                    ["path"] = remotePath,
                    ["uploadid"] = uploadId,
                    ["partseq"] = index.ToString(),
                }))
                {
                    Content = content,
                };
                request.Headers.TryAddWithoutValidation("User-Agent", "pan.baidu.com");
                var partResp = await SendBaiduJsonAsync(request, "上传分片", ct).ConfigureAwait(false);
                var responseMd5 = partResp.Value<string>("md5") ?? "";
                if (!string.IsNullOrWhiteSpace(responseMd5) && !string.Equals(responseMd5, md5s[index], StringComparison.OrdinalIgnoreCase))
                {
                    throw new ApiException("百度网盘分片校验失败");
                }
                uploaded += length;
                progress?.Report(new UploadProgress(uploaded, size));
            }
        }
        await BaiduFormPostAsync(
            BaiduUrl("https://pan.baidu.com/rest/2.0/xpan/file", new Dictionary<string, string>
            {
                ["method"] = "create",
                ["access_token"] = token,
            }),
            "创建文件",
            new Dictionary<string, string>
            {
                ["path"] = remotePath,
                ["size"] = size.ToString(),
                ["isdir"] = "0",
                ["block_list"] = blockListJson,
                ["uploadid"] = uploadId,
                ["rtype"] = "3",
            },
            ct).ConfigureAwait(false);
    }

    private async Task<MusicItem> UploadMusicByServerSessionAsync(
        string fileName,
        long size,
        Func<Stream> openStream,
        IProgress<UploadProgress>? progress,
        CancellationToken ct)
    {
        var prepareRoot = await PostJsonAsync("music/upload/prepare", new JObject
        {
            ["filename"] = fileName,
            ["size"] = size,
        }, null, ct).ConfigureAwait(false);
        var info = prepareRoot["data"] as JObject;
        if (info?.Value<bool?>("supported") != true) throw new ApiException("当前音乐存储不支持大文件上传");
        var uploadId = info.Value<string>("uploadId") ?? "";
        var chunkSize = info.Value<long?>("chunkSize") is > 0 ? info.Value<long>("chunkSize") : 4L * 1024 * 1024;
        var totalChunks = (int)Math.Max(1, Math.Ceiling(size / (double)chunkSize));
        long uploaded = 0;
        for (var index = 0; index < totalChunks; index++)
        {
            var start = index * chunkSize;
            var length = (int)Math.Min(chunkSize, size - start);
            var bytes = await ReadStreamRangeAsync(openStream, start, length, ct).ConfigureAwait(false);
            using var request = NewRequest(HttpMethod.Post, "music/upload/chunk", "uploadId=" + Uri.EscapeDataString(uploadId) + "&index=" + index);
            var content = new ByteArrayContent(bytes);
            content.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
            request.Content = content;
            await SendForJsonAsync(request, ct, _uploadHttp).ConfigureAwait(false);
            uploaded += length;
            progress?.Report(new UploadProgress(uploaded, size));
        }
        var completeRoot = await PostJsonAsync("music/upload/complete", new JObject { ["uploadId"] = uploadId }, null, ct).ConfigureAwait(false);
        var data = completeRoot["data"] as JObject ?? throw new ApiException("保存音乐失败");
        return ParseMusic(data);
    }

    private async Task<DownloadedMusic> DownloadMusicDirectToFileAsync(
        JObject ticket,
        string targetPath,
        IProgress<DownloadProgress>? progress,
        CancellationToken ct)
    {
        var url = ticket.Value<string>("url") ?? "";
        if (string.IsNullOrWhiteSpace(url)) throw new ApiException("下载地址为空");
        var headers = ticket["headers"] as JObject;
        var expectedTotal = ticket.Value<long?>("size") is > 0 ? ticket.Value<long?>("size") : null;
        var version = ticket.Value<string>("version")?.Trim();
        if (string.IsNullOrWhiteSpace(version)) version = null;
        var dir = Path.GetDirectoryName(targetPath);
        if (!string.IsNullOrWhiteSpace(dir)) Directory.CreateDirectory(dir!);
        var existing = File.Exists(targetPath) ? new FileInfo(targetPath).Length : 0;
        if (existing > 0 && expectedTotal != null && existing > expectedTotal.Value)
        {
            File.Delete(targetPath);
            existing = 0;
        }
        if (existing > 0 && expectedTotal != null && existing == expectedTotal.Value)
        {
            progress?.Report(new DownloadProgress(existing, expectedTotal));
            return new DownloadedMusic { Version = version, Size = existing };
        }
        using var request = new HttpRequestMessage(HttpMethod.Get, url);
        var userAgent = "pan.baidu.com";
        if (headers != null)
        {
            foreach (var prop in headers.Properties())
            {
                var name = prop.Name;
                var value = prop.Value?.ToString() ?? "";
                if (string.IsNullOrWhiteSpace(value)) continue;
                if (string.Equals(name, "User-Agent", StringComparison.OrdinalIgnoreCase))
                {
                    userAgent = value;
                    continue;
                }
                if (string.Equals(name, "Host", StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(name, "Content-Length", StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }
                request.Headers.TryAddWithoutValidation(name, value);
            }
        }
        request.Headers.TryAddWithoutValidation("User-Agent", userAgent);
        if (existing > 0) request.Headers.Range = new RangeHeaderValue(existing, null);
        try
        {
            using var response = await _baiduHttp.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct).ConfigureAwait(false);
            if (response.StatusCode == HttpStatusCode.RequestedRangeNotSatisfiable &&
                existing > 0 && expectedTotal != null && existing >= expectedTotal.Value)
            {
                progress?.Report(new DownloadProgress(existing, expectedTotal));
                return new DownloadedMusic { Version = version, Size = existing };
            }
            if (!response.IsSuccessStatusCode)
            {
                throw new ApiException($"下载音乐失败（HTTP {(int)response.StatusCode}）");
            }
            var append = existing > 0 && response.StatusCode == HttpStatusCode.PartialContent;
            if (!append && response.StatusCode != HttpStatusCode.OK)
            {
                throw new ApiException($"下载音乐失败（HTTP {(int)response.StatusCode}）");
            }
            var remaining = response.Content.Headers.ContentLength;
            long? total;
            if (response.StatusCode == HttpStatusCode.PartialContent)
            {
                total = remaining is >= 0 ? existing + remaining.Value : expectedTotal;
            }
            else
            {
                total = remaining is > 0 ? remaining.Value : expectedTotal;
            }
            using var input = await response.Content.ReadAsStreamAsync().ConfigureAwait(false);
            using var output = new FileStream(targetPath, append ? FileMode.Append : FileMode.Create, FileAccess.Write, FileShare.None);
            var buffer = new byte[64 * 1024];
            long received = append ? existing : 0;
            long lastReport = 0;
            var watch = System.Diagnostics.Stopwatch.StartNew();
            progress?.Report(new DownloadProgress(received, total));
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
            if (expectedTotal != null && received != expectedTotal.Value)
            {
                throw new ApiException("下载音乐校验失败：文件大小不一致");
            }
            return new DownloadedMusic { Version = version, Size = received };
        }
        catch (ApiException)
        {
            throw;
        }
        catch (OperationCanceledException)
        {
            throw new ApiException("下载音乐失败：请求超时");
        }
        catch (HttpRequestException ex)
        {
            throw new ApiException("下载音乐失败：" + ex.Message);
        }
    }

    private async Task<JObject?> PrepareDirectUploadAsync(string fileName, long size, string contentType, CancellationToken ct)
    {
        try
        {
            using var request = NewRequest(HttpMethod.Post, "sys-file/direct-upload/prepare");
            request.Content = JsonBody(new JObject
            {
                ["originName"] = fileName,
                ["size"] = size,
                ["isPublic"] = false,
                ["contentType"] = contentType,
            });
            var root = await SendForJsonAsync(request, ct).ConfigureAwait(false);
            return root["data"] as JObject;
        }
        catch (ApiException ex) when (ex.Code == 404 || ex.Code == 405)
        {
            return null;
        }
    }

    private async Task<string> UploadPutDirectAsync(
        JObject info,
        long size,
        string contentType,
        Func<Stream> openStream,
        IProgress<UploadProgress>? progress,
        CancellationToken ct)
    {
        var objectName = info.Value<string>("objectName") ?? "";
        var uploadUrl = info.Value<string>("uploadUrl");
        if (string.IsNullOrWhiteSpace(uploadUrl)) throw new ApiException("直传地址为空");
        using (var request = new HttpRequestMessage(HttpMethod.Put, uploadUrl))
        {
            request.Content = new ProgressStreamContent(openStream(), size, 0, size, progress, contentType, ct);
            ApplyUploadHeaders(request, info["headers"] as JObject);
            await SendDirectPutAsync(request, ct).ConfigureAwait(false);
        }
        var root = await PostJsonAsync("sys-file/direct-upload/complete", new JObject
        {
            ["objectName"] = objectName,
        }, null, ct).ConfigureAwait(false);
        var completed = (root["data"] as JObject)?.Value<string>("objectName");
        return string.IsNullOrWhiteSpace(completed) ? objectName : completed!;
    }

    private async Task<string> UploadMultipartDirectAsync(
        JObject info,
        long size,
        string contentType,
        Func<Stream> openStream,
        IProgress<UploadProgress>? progress,
        CancellationToken ct)
    {
        var objectName = info.Value<string>("objectName") ?? "";
        var uploadId = info.Value<string>("uploadId") ?? "";
        var partSize = info.Value<long?>("partSize") ?? 5L * 1024 * 1024;
        if (partSize <= 0) partSize = 5L * 1024 * 1024;
        var totalParts = (int)Math.Max(1, Math.Ceiling(size / (double)partSize));
        var parts = new JArray();
        long uploaded = 0;
        try
        {
            using var source = openStream();
            for (var partNumber = 1; partNumber <= totalParts; partNumber++)
            {
                var start = (partNumber - 1) * partSize;
                var length = (int)Math.Min(partSize, size - start);
                var partBytes = new byte[length];
                await ReadExactAsync(source, partBytes, ct).ConfigureAwait(false);
                var partRoot = await PostJsonAsync("sys-file/direct-upload/multipart/part-url", new JObject
                {
                    ["objectName"] = objectName,
                    ["uploadId"] = uploadId,
                    ["partNumber"] = partNumber,
                }, null, ct).ConfigureAwait(false);
                var pdata = partRoot["data"] as JObject ?? throw new ApiException("获取分片上传地址失败");
                var uploadUrl = pdata.Value<string>("uploadUrl");
                if (string.IsNullOrWhiteSpace(uploadUrl)) throw new ApiException("分片上传地址为空");
                string? etag;
                using (var request = new HttpRequestMessage(HttpMethod.Put, uploadUrl))
                {
                    request.Content = new ProgressStreamContent(new MemoryStream(partBytes, false), length, uploaded, size, progress, null, ct);
                    ApplyUploadHeaders(request, pdata["headers"] as JObject);
                    etag = await SendDirectPutAsync(request, ct).ConfigureAwait(false);
                }
                if (string.IsNullOrWhiteSpace(etag)) throw new ApiException("分片上传未返回 ETag");
                parts.Add(new JObject
                {
                    ["partNumber"] = partNumber,
                    ["etag"] = etag,
                });
                uploaded += length;
                progress?.Report(new UploadProgress(Math.Min(uploaded, size), size));
            }
            var root = await PostJsonAsync("sys-file/direct-upload/multipart/complete", new JObject
            {
                ["objectName"] = objectName,
                ["uploadId"] = uploadId,
                ["parts"] = parts,
            }, null, ct).ConfigureAwait(false);
            var completed = (root["data"] as JObject)?.Value<string>("objectName");
            return string.IsNullOrWhiteSpace(completed) ? objectName : completed!;
        }
        catch
        {
            try
            {
                await PostJsonAsync("sys-file/direct-upload/multipart/abort", new JObject
                {
                    ["objectName"] = objectName,
                    ["uploadId"] = uploadId,
                }, null, ct).ConfigureAwait(false);
            }
            catch
            {
                /* 忽略清理失败 */
            }
            throw;
        }
    }

    private static async Task ReadExactAsync(Stream stream, byte[] buffer, CancellationToken ct)
    {
        var offset = 0;
        while (offset < buffer.Length)
        {
            var read = await stream.ReadAsync(buffer, offset, buffer.Length - offset, ct).ConfigureAwait(false);
            if (read <= 0) throw new ApiException("读取音频文件失败");
            offset += read;
        }
    }

    private static void ApplyUploadHeaders(HttpRequestMessage request, JObject? headers)
    {
        if (headers == null) return;
        foreach (var prop in headers.Properties())
        {
            var name = prop.Name;
            if (string.Equals(name, "host", StringComparison.OrdinalIgnoreCase) ||
                string.Equals(name, "content-length", StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }
            var value = prop.Value?.ToString();
            if (string.IsNullOrEmpty(value)) continue;
            if (string.Equals(name, "content-type", StringComparison.OrdinalIgnoreCase))
            {
                if (request.Content != null)
                {
                    request.Content.Headers.Remove("Content-Type");
                    request.Content.Headers.TryAddWithoutValidation("Content-Type", value);
                }
                continue;
            }
            request.Headers.TryAddWithoutValidation(name, value);
        }
    }

    private async Task<string?> SendDirectPutAsync(HttpRequestMessage request, CancellationToken ct)
    {
        HttpResponseMessage response;
        try
        {
            response = await _uploadHttp.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct).ConfigureAwait(false);
        }
        catch (TaskCanceledException)
        {
            if (ct.IsCancellationRequested) throw;
            throw new DirectUploadException("直传失败：请求超时");
        }
        catch (HttpRequestException ex)
        {
            throw new DirectUploadException("直传失败：" + ex.Message);
        }
        using (response)
        {
            if (!response.IsSuccessStatusCode)
            {
                throw new DirectUploadException($"直传失败：HTTP {(int)response.StatusCode}");
            }
            if (response.Headers.ETag?.Tag != null)
            {
                return response.Headers.ETag.Tag.Trim('"');
            }
            if (response.Headers.TryGetValues("ETag", out var values))
            {
                var raw = values.FirstOrDefault();
                if (!string.IsNullOrWhiteSpace(raw)) return raw!.Trim().Trim('"');
            }
            return null;
        }
    }

    private async Task<string> UploadMusicByProxyAsync(
        string fileName,
        long size,
        string contentType,
        Func<Stream> openStream,
        IProgress<UploadProgress>? progress,
        CancellationToken ct)
    {
        using var form = new MultipartFormDataContent();
        var content = new ProgressStreamContent(openStream(), size, 0, size, progress, contentType, ct);
        form.Add(content, "file", SafeAsciiFileName(fileName, AudioExtension(fileName)));
        form.Add(new StringContent("false"), "isPublic");
        using var request = NewRequest(HttpMethod.Post, "sys-file/upload");
        request.Content = form;
        var root = await SendForJsonAsync(request, ct, _uploadHttp).ConfigureAwait(false);
        var data = root["data"] as JObject ?? throw new ApiException("上传失败");
        var objectName = data.Value<string>("objectName");
        if (string.IsNullOrWhiteSpace(objectName)) throw new ApiException("上传失败");
        progress?.Report(new UploadProgress(size, size));
        return objectName!;
    }

    private sealed class DirectUploadException : Exception
    {
        public DirectUploadException(string message) : base(message) { }
    }

    private sealed class ProgressStreamContent : HttpContent
    {
        private readonly Stream _source;
        private readonly long _startSent;
        private readonly long _totalBytes;
        private readonly IProgress<UploadProgress>? _progress;
        private readonly CancellationToken _ct;

        public ProgressStreamContent(
            Stream source,
            long length,
            long startSent,
            long totalBytes,
            IProgress<UploadProgress>? progress,
            string? contentType,
            CancellationToken ct = default)
        {
            _source = source;
            _startSent = startSent;
            _totalBytes = totalBytes;
            _progress = progress;
            _ct = ct;
            if (!string.IsNullOrWhiteSpace(contentType))
            {
                Headers.ContentType = MediaTypeHeaderValue.Parse(contentType);
            }
        }

        protected override async Task SerializeToStreamAsync(Stream stream, TransportContext? context)
        {
            var buffer = new byte[64 * 1024];
            long sent = 0;
            while (true)
            {
                var read = await _source.ReadAsync(buffer, 0, buffer.Length, _ct).ConfigureAwait(false);
                if (read <= 0) break;
                await stream.WriteAsync(buffer, 0, read, _ct).ConfigureAwait(false);
                sent += read;
                _progress?.Report(new UploadProgress(_startSent + sent, _totalBytes));
            }
        }

        protected override bool TryComputeLength(out long length)
        {
            length = _source is MemoryStream ms ? ms.Length : _source.Length;
            return true;
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing) _source.Dispose();
            base.Dispose(disposing);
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

    private static string BlankTo(string? value, string fallback) =>
        string.IsNullOrWhiteSpace(value) ? fallback : value!;
}

internal sealed class BaiduAuthException : Exception
{
    public BaiduAuthException() : base("百度网盘授权已失效") { }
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
