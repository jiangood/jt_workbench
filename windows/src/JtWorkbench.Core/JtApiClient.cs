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
            ["title"] = string.IsNullOrWhiteSpace(title) ? "无标题笔记" : title.Trim(),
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
        var content = new ByteArrayContent(bytes);
        content.Headers.ContentType = new MediaTypeHeaderValue("application/epub+zip");
        // .NET 的多部分表单对非 ASCII 文件名兼容性差，使用安全的 ASCII 文件名（书籍标题由后端解析 OPF 元数据得到）
        var safeNameText = string.IsNullOrWhiteSpace(fileName)
            ? "upload.epub"
            : new string(fileName.Select(ch => ch < 128 ? ch : '_').ToArray());
        if (!safeNameText.EndsWith(".epub", StringComparison.OrdinalIgnoreCase)) safeNameText += ".epub";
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

    public async Task<DownloadedMusic> DownloadMusicToFileAsync(
        string musicId,
        string targetPath,
        IProgress<DownloadProgress>? progress = null,
        CancellationToken ct = default)
    {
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
    };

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
