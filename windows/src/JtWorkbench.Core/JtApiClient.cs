using System.Net.Http;
using System.Net;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace JtWorkbench.Core;

public sealed class JtApiClient
{
    private readonly HttpClient _http;
    private readonly HttpClient _downloadHttp;
    private readonly HttpClient _uploadHttp;
    private readonly HttpClient _directHttp;
    private readonly NoteLocalStore? _noteStore;
    private readonly string _baseUrl;

    public string? SessionToken { get; set; }

    public string BaseUrl => _baseUrl;

    public JtApiClient(string baseUrl, HttpMessageHandler? handler = null, string? noteCachePath = null)
    {
        _baseUrl = (baseUrl ?? "").Trim().TrimEnd('/');
        if (!string.IsNullOrWhiteSpace(noteCachePath))
        {
            try { _noteStore = new NoteLocalStore(noteCachePath!); } catch { _noteStore = null; }
        }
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
        // 百度网盘直连下载使用独立客户端：不带工作台会话 Cookie，UA 由票据指定。
        _directHttp = new HttpClient(handler)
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
        if (await TrySyncNotesFromNetdiskAsync(ct).ConfigureAwait(false))
        {
            return _noteStore!.Folders();
        }
        try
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
            _noteStore?.ReplaceFolders(result);
            return result;
        }
        catch (ApiException)
        {
            var cached = _noteStore?.Folders();
            if (cached != null && (cached.Count > 0 || _noteStore!.HasSnapshot())) return cached;
            throw;
        }
    }

    public async Task CreateFolderAsync(string name, string? parentId = null, CancellationToken ct = default)
    {
        var displayName = string.IsNullOrWhiteSpace(name) ? "未命名文件夹" : name.Trim();
        try
        {
            var index = await FetchNetdiskIndexAsync(ct).ConfigureAwait(false);
            if (index != null)
            {
                if (index["folders"] is not JArray folders)
                {
                    folders = new JArray();
                    index["folders"] = folders;
                }
                var folderId = Guid.NewGuid().ToString("N");
                folders.Add(new JObject
                {
                    ["id"] = folderId,
                    ["name"] = displayName,
                    ["parentId"] = parentId,
                    ["seq"] = JValue.CreateNull(),
                });
                if (await UploadNetdiskIndexAsync(index, ct).ConfigureAwait(false))
                {
                    if (_noteStore != null)
                    {
                        var list = _noteStore.Folders();
                        list.Add(new NoteFolder { Id = folderId, Name = displayName });
                        _noteStore.ReplaceFolders(list);
                    }
                    return;
                }
            }
        }
        catch (UnauthorizedException) { throw; }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch { /* 回退后端 API */ }
        var body = new JObject { ["name"] = name.Trim() };
        if (!string.IsNullOrWhiteSpace(parentId)) body["parentId"] = parentId;
        var root = await PostJsonAsync("note/folders", body, null, ct).ConfigureAwait(false);
        if (_noteStore != null && root["data"] is JObject data)
        {
            var id = (data.Value<string>("id") ?? "").Trim();
            if (!string.IsNullOrEmpty(id))
            {
                var list = _noteStore.Folders();
                if (list.All(f => f.Id != id))
                {
                    list.Add(new NoteFolder { Id = id, Name = BlankTo(data.Value<string>("name"), name.Trim()) });
                    _noteStore.ReplaceFolders(list);
                }
            }
        }
    }

    public async Task UpdateFolderAsync(string id, string name, CancellationToken ct = default)
    {
        var displayName = string.IsNullOrWhiteSpace(name) ? "未命名文件夹" : name.Trim();
        try
        {
            var index = await FetchNetdiskIndexAsync(ct).ConfigureAwait(false);
            if (index != null && index["folders"] is JArray folders)
            {
                var found = false;
                foreach (var token in folders)
                {
                    if (token is JObject o && o.Value<string>("id") == id)
                    {
                        o["name"] = displayName;
                        found = true;
                        break;
                    }
                }
                if (found && await UploadNetdiskIndexAsync(index, ct).ConfigureAwait(false))
                {
                    if (_noteStore != null)
                    {
                        var list = _noteStore.Folders();
                        foreach (var folder in list)
                        {
                            if (folder.Id == id) folder.Name = displayName;
                        }
                        _noteStore.ReplaceFolders(list);
                    }
                    return;
                }
            }
        }
        catch (UnauthorizedException) { throw; }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch { /* 回退后端 API */ }
        await PostJsonAsync("note/folders/update", new JObject { ["id"] = id, ["name"] = name.Trim() }, null, ct).ConfigureAwait(false);
        if (_noteStore != null)
        {
            var list = _noteStore.Folders();
            foreach (var folder in list)
            {
                if (folder.Id == id) folder.Name = displayName;
            }
            _noteStore.ReplaceFolders(list);
        }
    }

    public async Task DeleteFolderAsync(string id, CancellationToken ct = default)
    {
        try
        {
            var index = await FetchNetdiskIndexAsync(ct).ConfigureAwait(false);
            if (index != null && index["folders"] is JArray folders)
            {
                var kept = new JArray();
                foreach (var token in folders)
                {
                    if (token is not JObject o) continue;
                    if (o.Value<string>("id") == id) continue;
                    if (o.Value<string>("parentId") == id) o["parentId"] = JValue.CreateNull();
                    kept.Add(o);
                }
                index["folders"] = kept;
                if (index["notes"] is JObject notes)
                {
                    foreach (var prop in notes.Properties())
                    {
                        if (prop.Value is JObject meta && meta.Value<string>("folderId") == id)
                        {
                            meta["folderId"] = JValue.CreateNull();
                        }
                    }
                }
                if (await UploadNetdiskIndexAsync(index, ct).ConfigureAwait(false))
                {
                    _noteStore?.DeleteFolder(id);
                    return;
                }
            }
        }
        catch (UnauthorizedException) { throw; }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch { /* 回退后端 API */ }
        using var request = NewRequest(HttpMethod.Delete, "note/folders/" + Uri.EscapeDataString(id));
        await SendForJsonAsync(request, ct).ConfigureAwait(false);
        _noteStore?.DeleteFolder(id);
    }

    public async Task<List<NoteItem>> GetNotesAsync(bool trash = false, bool starred = false, string? keyword = null, string? folderId = null, CancellationToken ct = default)
    {
        if (await TrySyncNotesFromNetdiskAsync(ct).ConfigureAwait(false))
        {
            return _noteStore!.QueryNotes(trash, starred, keyword, folderId);
        }
        try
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
        catch (ApiException)
        {
            var cached = _noteStore?.QueryNotes(trash, starred, keyword, folderId);
            if (cached != null && (cached.Count > 0 || _noteStore!.HasSnapshot())) return cached;
            throw;
        }
    }

    public async Task<NoteItem?> GetNoteInfoAsync(string id, CancellationToken ct = default)
    {
        var cached = _noteStore?.GetNote(id);
        if (cached != null && (cached.Content != null || cached.Encrypted)) return cached;
        if (await TrySyncNotesFromNetdiskAsync(ct).ConfigureAwait(false))
        {
            cached = _noteStore?.GetNote(id);
            if (cached != null) return cached;
        }
        try
        {
            var root = await GetJsonAsync("note/info/" + Uri.EscapeDataString(id), null, ct).ConfigureAwait(false);
            var data = root["data"] as JObject;
            var note = data == null ? null : ParseNote(data);
            if (note != null) _noteStore?.UpsertNote(note);
            return note;
        }
        catch (ApiException)
        {
            var fallback = _noteStore?.GetNote(id);
            if (fallback != null) return fallback;
            throw;
        }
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
        if (!encrypted && string.IsNullOrEmpty(password))
        {
            try
            {
                var direct = await TrySaveNoteDirectAsync(id, title ?? "", content ?? "", folderId, ct).ConfigureAwait(false);
                if (direct != null) return direct;
            }
            catch (UnauthorizedException) { throw; }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
            catch { /* 回退后端 API */ }
        }
        var path = string.IsNullOrEmpty(id) ? "note/create" : "note/update";
        var root = await PostJsonAsync(path, body, null, ct).ConfigureAwait(false);
        var data = root["data"] as JObject ?? throw new ApiException("保存笔记失败");
        var saved = ParseNote(data);
        _noteStore?.UpsertNote(saved);
        return saved;
    }

    public async Task DeleteNoteAsync(string id, CancellationToken ct = default)
    {
        try
        {
            var now = NextNoteTime();
            if (await TryMutateIndexAsync(id, meta =>
            {
                meta["deletedAt"] = now;
                meta["updateTime"] = now;
            }, ct).ConfigureAwait(false))
            {
                _noteStore?.MarkDeleted(id, now);
                return;
            }
        }
        catch (UnauthorizedException) { throw; }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch { /* 回退后端 API */ }
        await PostJsonAsync("note/delete", new JObject { ["id"] = id }, null, ct).ConfigureAwait(false);
        _noteStore?.MarkDeleted(id, null);
    }

    public async Task RestoreNoteAsync(string id, CancellationToken ct = default)
    {
        try
        {
            if (await TryMutateIndexAsync(id, meta =>
            {
                meta["deletedAt"] = JValue.CreateNull();
                meta["updateTime"] = NextNoteTime();
            }, ct).ConfigureAwait(false))
            {
                _noteStore?.Restore(id);
                return;
            }
        }
        catch (UnauthorizedException) { throw; }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch { /* 回退后端 API */ }
        await PostJsonAsync("note/restore", new JObject { ["id"] = id }, null, ct).ConfigureAwait(false);
        _noteStore?.Restore(id);
    }

    public async Task PurgeNoteAsync(string id, CancellationToken ct = default)
    {
        try
        {
            var index = await FetchNetdiskIndexAsync(ct).ConfigureAwait(false);
            if (index != null && index["notes"] is JObject notes && notes[id] != null)
            {
                notes.Remove(id);
                if (await UploadNetdiskIndexAsync(index, ct).ConfigureAwait(false))
                {
                    _noteStore?.Purge(id);
                    return;
                }
            }
        }
        catch (UnauthorizedException) { throw; }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch { /* 回退后端 API */ }
        await PostJsonAsync("note/purge", new JObject { ["id"] = id }, null, ct).ConfigureAwait(false);
        _noteStore?.Purge(id);
    }

    public async Task StarNoteAsync(string id, bool starred, CancellationToken ct = default)
    {
        try
        {
            if (await TryMutateIndexAsync(id, meta =>
            {
                meta["starred"] = starred;
                meta["updateTime"] = NextNoteTime();
            }, ct).ConfigureAwait(false))
            {
                _noteStore?.SetStarred(id, starred);
                return;
            }
        }
        catch (UnauthorizedException) { throw; }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch { /* 回退后端 API */ }
        await PostJsonAsync("note/star", new JObject { ["id"] = id, ["starred"] = starred }, null, ct).ConfigureAwait(false);
        _noteStore?.SetStarred(id, starred);
    }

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
        CreateTime = o.Value<string>("createTime"),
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
        var rawName = string.IsNullOrWhiteSpace(fileName) ? "upload.epub" : fileName!.Trim();
        rawName = rawName.Replace("\r", "").Replace("\n", "").Replace("\"", "_");
        if (!rawName.EndsWith(".epub", StringComparison.OrdinalIgnoreCase) &&
            !rawName.EndsWith(".pdf", StringComparison.OrdinalIgnoreCase))
        {
            rawName += ".epub";
        }
        if (bytes.Length > 0)
        {
            var directInfo = await TryPrepareGenericBaiduUploadAsync(new JObject
            {
                ["area"] = "book",
                ["filename"] = rawName,
                ["size"] = bytes.Length,
            }, ct).ConfigureAwait(false);
            if (directInfo != null)
            {
                var tempPath = Path.Combine(Path.GetTempPath(), "jt-book-" + Guid.NewGuid().ToString("N") + ".upload");
                try
                {
                    File.WriteAllBytes(tempPath, bytes);
                    var directData = await UploadViaGenericBaiduDirectAsync(
                        directInfo, tempPath, bytes.Length, "storage/baidu/upload/complete", null, ct).ConfigureAwait(false);
                    if (directData["item"] is JObject item) return ParseBook(item);
                }
                catch (UnauthorizedException) { throw; }
                catch (OperationCanceledException) { throw; }
                catch (ApiException) { /* 回退后端 multipart 上传 */ }
                catch (HttpRequestException) { /* 回退后端 multipart 上传 */ }
                finally { TryDelete(tempPath); }
            }
        }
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
        var ticket = await TryGetBaiduTicketAsync(new JObject
        {
            ["area"] = "book",
            ["id"] = bookId,
        }, ct).ConfigureAwait(false);
        if (ticket != null)
        {
            try
            {
                var (directSize, directVersion) = await DownloadBaiduTicketToFileAsync(ticket, targetPath, progress, ct).ConfigureAwait(false);
                return new DownloadedBook { Version = directVersion, Size = directSize };
            }
            catch (UnauthorizedException)
            {
                TryDelete(targetPath);
                throw;
            }
            catch (OperationCanceledException)
            {
                TryDelete(targetPath);
                throw;
            }
            catch (ApiException)
            {
                // 直连失败回退后端代理
                TryDelete(targetPath);
            }
        }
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

    private sealed class BaiduAuthException : Exception
    {
        public BaiduAuthException() : base("百度网盘授权已失效") { }
    }

    private static string Md5Hex(byte[] bytes)
    {
        using var md5 = MD5.Create();
        return BitConverter.ToString(md5.ComputeHash(bytes)).Replace("-", "").ToLowerInvariant();
    }

    private static byte[] ReadFilePart(string path, long offset, int length)
    {
        var buffer = new byte[length];
        using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
        stream.Seek(offset, SeekOrigin.Begin);
        var read = 0;
        while (read < length)
        {
            var n = stream.Read(buffer, read, length - read);
            if (n <= 0) throw new ApiException("读取待上传文件失败");
            read += n;
        }
        return buffer;
    }

    private static string WithQuery(string url, IEnumerable<KeyValuePair<string, string>> query)
    {
        var qs = string.Join("&", query.Select(kv =>
            Uri.EscapeDataString(kv.Key) + "=" + Uri.EscapeDataString(kv.Value)));
        return url + (url.Contains("?") ? "&" : "?") + qs;
    }

    private static void EnsureBaiduOk(JObject json, string what)
    {
        var errnoToken = json["errno"] ?? json["error_code"];
        var errno = 0;
        if (errnoToken != null && errnoToken.Type != JTokenType.Null)
        {
            int.TryParse(errnoToken.ToString(), out errno);
        }
        if (errno == 0) return;
        if (errno == -6 || errno == 110 || errno == 20016 || errno == 20017 || errno == 31045)
        {
            throw new BaiduAuthException();
        }
        var message = json.Value<string>("errmsg") ?? json.Value<string>("error_msg") ?? "";
        throw new ApiException($"{what} 失败（错误码 {errno}）" + (string.IsNullOrWhiteSpace(message) ? "" : "：" + message));
    }

    private async Task<JObject> BaiduFormPostAsync(
        string url,
        IDictionary<string, string> fields,
        string what,
        CancellationToken ct)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, url)
        {
            Content = new FormUrlEncodedContent(fields),
        };
        request.Headers.TryAddWithoutValidation("User-Agent", "pan.baidu.com");
        try
        {
            using var response = await _directHttp.SendAsync(request, ct).ConfigureAwait(false);
            var raw = await response.Content.ReadAsStringAsync().ConfigureAwait(false);
            if (!response.IsSuccessStatusCode)
            {
                throw new ApiException($"{what}失败（HTTP {(int)response.StatusCode}）");
            }
            JObject json;
            try
            {
                json = JObject.Parse(raw);
            }
            catch (Exception)
            {
                throw new ApiException($"{what}返回格式异常");
            }
            EnsureBaiduOk(json, what);
            return json;
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch (ApiException)
        {
            throw;
        }
        catch (TaskCanceledException)
        {
            throw new ApiException($"{what}超时");
        }
        catch (HttpRequestException ex)
        {
            throw new ApiException($"百度网盘请求失败：{ex.Message}");
        }
    }

    private async Task<JObject> BaiduGetJsonAsync(string url, string what, CancellationToken ct)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, url);
        request.Headers.TryAddWithoutValidation("User-Agent", "pan.baidu.com");
        try
        {
            using var response = await _directHttp.SendAsync(request, ct).ConfigureAwait(false);
            var raw = await response.Content.ReadAsStringAsync().ConfigureAwait(false);
            if (!response.IsSuccessStatusCode)
            {
                throw new ApiException($"{what}失败（HTTP {(int)response.StatusCode}）");
            }
            var json = JObject.Parse(raw);
            EnsureBaiduOk(json, what);
            return json;
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch (ApiException)
        {
            throw;
        }
        catch (TaskCanceledException)
        {
            throw new ApiException($"{what}超时");
        }
        catch (HttpRequestException ex)
        {
            throw new ApiException($"百度网盘请求失败：{ex.Message}");
        }
    }

    /// <summary>按百度网盘分片协议直连上传（precreate → 上传分片 → create）。</summary>
    private async Task UploadToBaiduDirectAsync(
        JObject info,
        string filePath,
        long size,
        IProgress<UploadProgress>? progress,
        CancellationToken ct)
    {
        var remotePath = (info.Value<string>("remotePath") ?? "").Trim();
        var token = (info.Value<string>("accessToken") ?? "").Trim();
        if (string.IsNullOrWhiteSpace(remotePath) || string.IsNullOrWhiteSpace(token))
        {
            throw new ApiException("直连上传参数不完整");
        }
        var blockSize = info.Value<long?>("chunkSize") is > 0 ? info.Value<long>("chunkSize") : 4L * 1024 * 1024;
        var totalChunks = (int)Math.Max(1, Math.Ceiling(size / (double)blockSize));
        var md5s = new List<string>(totalChunks);
        for (var index = 0; index < totalChunks; index++)
        {
            var start = index * blockSize;
            var length = (int)Math.Min(blockSize, size - start);
            md5s.Add(Md5Hex(ReadFilePart(filePath, start, length)));
        }
        var blockList = new JArray();
        foreach (var item in md5s) blockList.Add(item);
        var blockListJson = blockList.ToString(Formatting.None);

        var pre = await BaiduFormPostAsync(
            WithQuery("https://pan.baidu.com/rest/2.0/xpan/file", new Dictionary<string, string>
            {
                ["method"] = "precreate",
                ["access_token"] = token,
            }),
            new Dictionary<string, string>
            {
                ["path"] = remotePath,
                ["size"] = size.ToString(),
                ["isdir"] = "0",
                ["block_list"] = blockListJson,
                ["autoinit"] = "1",
                ["rtype"] = "3",
            },
            "预上传",
            ct).ConfigureAwait(false);
        var uploadId = (pre.Value<string>("uploadid") ?? "").Trim();
        if (string.IsNullOrWhiteSpace(uploadId)) throw new ApiException("百度网盘预上传未返回 uploadid");
        var needed = pre["block_list"] as JArray;
        var indexes = needed == null
            ? Enumerable.Range(0, totalChunks).ToList()
            : needed.Select(tokenItem => tokenItem.Value<int>()).Where(i => i >= 0 && i < totalChunks).ToList();
        if (indexes.Count > 0)
        {
            var located = await BaiduGetJsonAsync(
                WithQuery("https://d.pcs.baidu.com/rest/2.0/pcs/file", new Dictionary<string, string>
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
            var uploadHost = "";
            if (located["servers"] is JArray servers)
            {
                foreach (var serverToken in servers)
                {
                    var server = (serverToken as JObject)?.Value<string>("server")?.Trim().TrimEnd('/');
                    if (!string.IsNullOrEmpty(server) && server!.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
                    {
                        uploadHost = server;
                        break;
                    }
                }
            }
            if (string.IsNullOrWhiteSpace(uploadHost))
            {
                var host = located.Value<string>("host")?.Trim().TrimEnd('/');
                if (!string.IsNullOrWhiteSpace(host))
                {
                    uploadHost = host!.StartsWith("https://", StringComparison.OrdinalIgnoreCase) ? host : "https://" + host;
                }
            }
            if (string.IsNullOrWhiteSpace(uploadHost)) throw new ApiException("百度网盘未返回可用的上传域名");
            long uploadedTotal = 0;
            foreach (var index in indexes)
            {
                ct.ThrowIfCancellationRequested();
                var start = index * blockSize;
                var length = (int)Math.Min(blockSize, size - start);
                var partBytes = ReadFilePart(filePath, start, length);
                using var form = new MultipartFormDataContent();
                var content = new ByteArrayContent(partBytes);
                content.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
                form.Add(content, "file", $"part_{index}");
                var url = WithQuery(uploadHost + "/rest/2.0/pcs/superfile2", new Dictionary<string, string>
                {
                    ["method"] = "upload",
                    ["type"] = "tmpfile",
                    ["access_token"] = token,
                    ["path"] = remotePath,
                    ["uploadid"] = uploadId,
                    ["partseq"] = index.ToString(),
                });
                using var request = new HttpRequestMessage(HttpMethod.Post, url) { Content = form };
                request.Headers.TryAddWithoutValidation("User-Agent", "pan.baidu.com");
                try
                {
                    using var response = await _directHttp.SendAsync(request, ct).ConfigureAwait(false);
                    var raw = await response.Content.ReadAsStringAsync().ConfigureAwait(false);
                    if (!response.IsSuccessStatusCode)
                    {
                        throw new ApiException($"上传分片失败（HTTP {(int)response.StatusCode}）");
                    }
                    var partJson = JObject.Parse(raw);
                    EnsureBaiduOk(partJson, "上传分片");
                    var responseMd5 = (partJson.Value<string>("md5") ?? "").Trim();
                    if (!string.IsNullOrEmpty(responseMd5) &&
                        !string.Equals(responseMd5, md5s[index], StringComparison.OrdinalIgnoreCase))
                    {
                        throw new ApiException("百度网盘分片校验失败");
                    }
                }
                catch (OperationCanceledException) when (ct.IsCancellationRequested)
                {
                    throw;
                }
                catch (ApiException)
                {
                    throw;
                }
                catch (TaskCanceledException)
                {
                    throw new ApiException("上传分片超时");
                }
                catch (HttpRequestException ex)
                {
                    throw new ApiException($"百度网盘上传失败：{ex.Message}");
                }
                uploadedTotal += length;
                progress?.Report(new UploadProgress(uploadedTotal, size));
            }
        }
        await BaiduFormPostAsync(
            WithQuery("https://pan.baidu.com/rest/2.0/xpan/file", new Dictionary<string, string>
            {
                ["method"] = "create",
                ["access_token"] = token,
            }),
            new Dictionary<string, string>
            {
                ["path"] = remotePath,
                ["size"] = size.ToString(),
                ["isdir"] = "0",
                ["block_list"] = blockListJson,
                ["uploadid"] = uploadId,
                ["rtype"] = "3",
            },
            "创建文件",
            ct).ConfigureAwait(false);
    }

    private async Task<string> RefreshBaiduAccessTokenAsync(CancellationToken ct)
    {
        var root = await PostJsonAsync("storage/baidu/token", new JObject(), null, ct).ConfigureAwait(false);
        return ((root["data"] as JObject)?.Value<string>("accessToken") ?? "").Trim();
    }

    /// <summary>通用直连上传：上传到百度后调用完成接口；返回 data（{supported, area, key, item}）。</summary>
    private async Task<JObject?> FetchNetdiskIndexAsync(CancellationToken ct)
    {
        var ticket = await TryGetBaiduTicketAsync(new JObject
        {
            ["area"] = "netdisk",
            ["path"] = "笔记/.jt/index.json",
        }, ct).ConfigureAwait(false);
        if (ticket == null) return null;
        var bytes = await DownloadBaiduTicketBytesAsync(ticket, ct).ConfigureAwait(false);
        if (bytes == null) return null;
        try { return JObject.Parse(Encoding.UTF8.GetString(bytes)); }
        catch { return null; }
    }

    private async Task<bool> UploadNetdiskBytesAsync(string dir, string fileName, byte[] bytes, CancellationToken ct)
    {
        var info = await TryPrepareGenericBaiduUploadAsync(new JObject
        {
            ["area"] = "netdisk",
            ["dir"] = dir,
            ["filename"] = fileName,
            ["size"] = bytes.Length,
            ["overwrite"] = true,
        }, ct).ConfigureAwait(false);
        if (info == null) return false;
        var tempPath = Path.Combine(Path.GetTempPath(), "jt-note-up-" + Guid.NewGuid().ToString("N") + ".tmp");
        try
        {
            File.WriteAllBytes(tempPath, bytes);
            await UploadViaGenericBaiduDirectAsync(
                info, tempPath, bytes.Length, "storage/baidu/upload/complete", null, ct).ConfigureAwait(false);
            return true;
        }
        catch (UnauthorizedException) { throw; }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch { return false; }
        finally { TryDelete(tempPath); }
    }

    private async Task<bool> UploadNetdiskIndexAsync(JObject index, CancellationToken ct)
    {
        index["updatedAt"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var bytes = Encoding.UTF8.GetBytes(index.ToString(Formatting.None));
        if (!await UploadNetdiskBytesAsync("笔记/.jt", "index.json", bytes, ct).ConfigureAwait(false)) return false;
        _noteStore?.SetIndexUpdatedAt(index["updatedAt"]?.ToString());
        return true;
    }

    private static string NextNoteTime() => DateTime.Now.ToString("yyyy-MM-ddTHH:mm:ss");

    private static string SafeNoteFileName(string? title)
    {
        var cleaned = Regex.Replace(title ?? "", "[\\\\/:*?\"<>|\\x00-\\x1f]", "_").Trim().Trim('.');
        if (string.IsNullOrWhiteSpace(cleaned)) cleaned = "无标题";
        return cleaned.Length > 80 ? cleaned.Substring(0, 80) : cleaned;
    }

    private static byte[] BuildNoteMarkdown(JObject meta, string content)
    {
        var encoded = Convert.ToBase64String(Encoding.UTF8.GetBytes(meta.ToString(Formatting.None)));
        return Encoding.UTF8.GetBytes("<!-- jt-note-meta: " + encoded + " -->\n" + (content ?? ""));
    }

    private async Task<NoteItem?> TrySaveNoteDirectAsync(
        string? id,
        string title,
        string content,
        string? folderId,
        CancellationToken ct)
    {
        var index = await FetchNetdiskIndexAsync(ct).ConfigureAwait(false);
        if (index == null) return null;
        if (index["notes"] is not JObject notes)
        {
            notes = new JObject();
            index["notes"] = notes;
        }
        var noteId = string.IsNullOrWhiteSpace(id) ? Guid.NewGuid().ToString("N") : id!;
        var existingMeta = string.IsNullOrWhiteSpace(id) ? null : notes[noteId] as JObject;
        if (!string.IsNullOrWhiteSpace(id) && existingMeta == null) return null;
        var meta = existingMeta != null ? (JObject)existingMeta.DeepClone() : new JObject();
        var now = NextNoteTime();
        var displayTitle = string.IsNullOrWhiteSpace(title) ? "无标题笔记" : title.Trim();
        var oldFile = existingMeta?.Value<string>("file")?.Trim() ?? "";
        var fileKey = !string.IsNullOrEmpty(oldFile)
            ? oldFile
            : "baidu:笔记/" + SafeNoteFileName(displayTitle) + "-" + noteId.Substring(0, 8) + ".md";
        meta["id"] = noteId;
        meta["title"] = displayTitle;
        if (string.IsNullOrWhiteSpace(folderId)) meta["folderId"] = JValue.CreateNull();
        else meta["folderId"] = folderId;
        if (meta["attachments"] == null) meta["attachments"] = JValue.CreateNull();
        if (meta["readState"] == null) meta["readState"] = 0;
        meta["encrypted"] = false;
        meta["encryptedData"] = JValue.CreateNull();
        if (meta["starred"] == null) meta["starred"] = false;
        if (meta["deletedAt"] == null) meta["deletedAt"] = JValue.CreateNull();
        if (meta["createTime"] == null || meta["createTime"]!.Type == JTokenType.Null) meta["createTime"] = now;
        meta["updateTime"] = now;
        meta["file"] = fileKey;
        notes[noteId] = meta;

        var rel = fileKey.StartsWith("baidu:", StringComparison.Ordinal) ? fileKey.Substring("baidu:".Length) : fileKey;
        var slash = rel.LastIndexOf('/');
        var dir = slash > 0 ? rel.Substring(0, slash) : "";
        var fileName = slash >= 0 ? rel.Substring(slash + 1) : rel;
        if (!await UploadNetdiskBytesAsync(dir, fileName, BuildNoteMarkdown(meta, content), ct).ConfigureAwait(false)) return null;
        if (!await UploadNetdiskIndexAsync(index, ct).ConfigureAwait(false)) return null;

        var deletedAt = meta["deletedAt"]?.Type == JTokenType.Null ? null : meta.Value<string>("deletedAt");
        var folderName = string.IsNullOrWhiteSpace(folderId)
            ? null
            : _noteStore?.Folders().FirstOrDefault(f => f.Id == folderId)?.Name;
        var item = new NoteItem
        {
            Id = noteId,
            Title = displayTitle,
            Content = content,
            FolderId = string.IsNullOrWhiteSpace(folderId) ? null : folderId,
            FolderName = folderName,
            Encrypted = false,
            Starred = meta.Value<bool?>("starred") ?? false,
            DeletedAt = deletedAt,
            UpdateTime = now,
            CreateTime = meta.Value<string>("createTime"),
        };
        _noteStore?.UpsertNote(item);
        return item;
    }

    private async Task<bool> TryMutateIndexAsync(string noteId, Action<JObject> mutate, CancellationToken ct)
    {
        var index = await FetchNetdiskIndexAsync(ct).ConfigureAwait(false);
        if (index == null || index["notes"] is not JObject notes) return false;
        if (notes[noteId] is not JObject meta) return false;
        mutate(meta);
        notes[noteId] = meta;
        return await UploadNetdiskIndexAsync(index, ct).ConfigureAwait(false);
    }

    private async Task<JObject> UploadViaGenericBaiduDirectAsync(
        JObject info,
        string filePath,
        long size,
        string completePath,
        IProgress<UploadProgress>? progress,
        CancellationToken ct)
    {
        var uploadId = (info.Value<string>("uploadId") ?? "").Trim();
        if (string.IsNullOrWhiteSpace(uploadId)) throw new ApiException("直连上传会话无效");
        try
        {
            await UploadToBaiduDirectAsync(info, filePath, size, progress, ct).ConfigureAwait(false);
        }
        catch (BaiduAuthException)
        {
            var newToken = await RefreshBaiduAccessTokenAsync(ct).ConfigureAwait(false);
            if (string.IsNullOrWhiteSpace(newToken)) throw new ApiException("百度网盘授权已失效");
            var retry = (JObject)info.DeepClone();
            retry["accessToken"] = newToken;
            await UploadToBaiduDirectAsync(retry, filePath, size, progress, ct).ConfigureAwait(false);
        }
        var completed = await PostJsonAsync(completePath, new JObject { ["uploadId"] = uploadId }, null, ct).ConfigureAwait(false);
        progress?.Report(new UploadProgress(size, size));
        return completed["data"] as JObject ?? throw new ApiException("保存上传结果失败");
    }

    private async Task<JObject?> TryPrepareGenericBaiduUploadAsync(JObject body, CancellationToken ct)
    {
        try
        {
            var root = await PostJsonAsync("storage/baidu/upload/prepare", body, null, ct).ConfigureAwait(false);
            var data = root["data"] as JObject;
            return data?.Value<bool?>("supported") == true ? data : null;
        }
        catch (ApiException)
        {
            return null;
        }
    }

    /// <summary>下载百度票据指向的 dlink 原始字节（不带工作台 Cookie）；失败返回 null。</summary>
    private async Task<byte[]?> DownloadBaiduTicketBytesAsync(JObject ticket, CancellationToken ct)
    {
        var url = ticket.Value<string>("url")?.Trim();
        if (string.IsNullOrWhiteSpace(url)) return null;
        using var request = new HttpRequestMessage(HttpMethod.Get, url);
        var headers = ticket["headers"] as JObject;
        var userAgent = "pan.baidu.com";
        if (headers != null)
        {
            foreach (var property in headers.Properties())
            {
                if (string.Equals(property.Name, "Host", StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(property.Name, "Content-Length", StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }
                var value = property.Value?.ToString();
                if (string.IsNullOrEmpty(value)) continue;
                if (string.Equals(property.Name, "User-Agent", StringComparison.OrdinalIgnoreCase))
                {
                    userAgent = value!;
                    continue;
                }
                request.Headers.TryAddWithoutValidation(property.Name, value);
            }
        }
        request.Headers.TryAddWithoutValidation("User-Agent", userAgent);
        try
        {
            using var response = await _directHttp.SendAsync(request, ct).ConfigureAwait(false);
            if (!response.IsSuccessStatusCode) return null;
            return await response.Content.ReadAsByteArrayAsync().ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch
        {
            return null;
        }
    }

    private async Task<(JObject? Meta, string? Content)?> TryFetchNetdiskNoteFileAsync(string fileKey, CancellationToken ct)
    {
        var ticket = await TryGetBaiduTicketAsync(new JObject
        {
            ["area"] = "netdisk",
            ["key"] = fileKey,
        }, ct).ConfigureAwait(false);
        if (ticket == null) return null;
        var bytes = await DownloadBaiduTicketBytesAsync(ticket, ct).ConfigureAwait(false);
        if (bytes == null) return null;
        var text = Encoding.UTF8.GetString(bytes);
        if (text.StartsWith("v1:", StringComparison.Ordinal)) return (null, null);
        var lineEnd = text.IndexOf('\n');
        var firstLine = lineEnd >= 0 ? text.Substring(0, lineEnd) : text;
        var content = lineEnd >= 0 ? text.Substring(lineEnd + 1) : "";
        const string prefix = "<!-- jt-note-meta: ";
        const string suffix = " -->";
        if (firstLine.StartsWith(prefix, StringComparison.Ordinal) &&
            firstLine.EndsWith(suffix, StringComparison.Ordinal))
        {
            try
            {
                var encoded = firstLine.Substring(prefix.Length, firstLine.Length - prefix.Length - suffix.Length);
                var json = Encoding.UTF8.GetString(Convert.FromBase64String(encoded));
                return (JObject.Parse(json), content);
            }
            catch
            {
                return (null, content);
            }
        }
        return (null, content);
    }

    /// <summary>从网盘「笔记/.jt/index.json + *.md」同步到本地 SQLite；失败返回 false 以回退后端 API/本地缓存。</summary>
    private async Task<bool> TrySyncNotesFromNetdiskAsync(CancellationToken ct)
    {
        var store = _noteStore;
        if (store == null) return false;
        var indexTicket = await TryGetBaiduTicketAsync(new JObject
        {
            ["area"] = "netdisk",
            ["path"] = "笔记/.jt/index.json",
        }, ct).ConfigureAwait(false);
        if (indexTicket == null) return false;
        var indexBytes = await DownloadBaiduTicketBytesAsync(indexTicket, ct).ConfigureAwait(false);
        if (indexBytes == null) return false;
        JObject index;
        try { index = JObject.Parse(Encoding.UTF8.GetString(indexBytes)); }
        catch { return false; }
        var updatedAt = index["updatedAt"]?.ToString();
        if (!string.IsNullOrWhiteSpace(updatedAt) && store.IndexUpdatedAt() == updatedAt && store.HasSnapshot()) return true;

        var folders = new List<NoteFolder>();
        var folderNames = new Dictionary<string, string>();
        if (index["folders"] is JArray foldersArr)
        {
            foreach (var token in foldersArr)
            {
                if (token is not JObject o) continue;
                var id = (o.Value<string>("id") ?? "").Trim();
                if (string.IsNullOrEmpty(id)) continue;
                var name = o.Value<string>("name");
                if (string.IsNullOrWhiteSpace(name)) name = "未命名文件夹";
                folders.Add(new NoteFolder { Id = id, Name = name! });
                folderNames[id] = name!;
            }
        }
        var notes = new List<NoteItem>();
        if (index["notes"] is JObject notesObj)
        {
            foreach (var property in notesObj.Properties())
            {
                if (property.Value is not JObject meta) continue;
                var noteId = (meta.Value<string>("id") ?? "").Trim();
                if (string.IsNullOrEmpty(noteId)) noteId = property.Name;
                var fileKey = (meta.Value<string>("file") ?? "").Trim();
                var encryptedData = meta.Value<string>("encryptedData");
                var encrypted = (meta.Value<bool?>("encrypted") ?? false) || !string.IsNullOrWhiteSpace(encryptedData);
                var updateTime = meta.Value<string>("updateTime");
                string? content = null;
                if (!string.IsNullOrEmpty(fileKey) && !encrypted)
                {
                    var cached = store.GetNote(noteId);
                    if (cached != null && cached.UpdateTime == updateTime && cached.Content != null)
                    {
                        content = cached.Content;
                    }
                    else
                    {
                        var parsed = await TryFetchNetdiskNoteFileAsync(fileKey, ct).ConfigureAwait(false);
                        if (parsed == null) return false;
                        if (parsed.Value.Meta == null && parsed.Value.Content == null)
                        {
                            // 外层 v1 密文无法本地解密：标记加密，打开时走后端解锁 API
                            encrypted = true;
                        }
                        else
                        {
                            content = parsed.Value.Content;
                        }
                    }
                }
                var folderId = meta.Value<string>("folderId");
                if (string.IsNullOrWhiteSpace(folderId)) folderId = null;
                notes.Add(new NoteItem
                {
                    Id = noteId,
                    Title = BlankTo(meta.Value<string>("title"), "无标题笔记"),
                    Content = content,
                    FolderId = folderId,
                    FolderName = folderId != null && folderNames.TryGetValue(folderId, out var folderName) ? folderName : null,
                    Encrypted = encrypted,
                    Starred = meta.Value<bool?>("starred") ?? false,
                    DeletedAt = meta.Value<string>("deletedAt"),
                    UpdateTime = updateTime,
                    CreateTime = meta.Value<string>("createTime"),
                });
            }
        }
        store.ReplaceSnapshot(folders, notes, updatedAt);
        return true;
    }

    /// <summary>获取通用百度网盘下载票据；接口不存在/不支持时返回 null 以回退后端代理下载。</summary>
    private async Task<JObject?> TryGetBaiduTicketAsync(JObject body, CancellationToken ct)
    {
        try
        {
            var root = await PostJsonAsync("storage/baidu/ticket", body, null, ct).ConfigureAwait(false);
            var data = root["data"] as JObject;
            return data?.Value<bool?>("supported") == true ? data : null;
        }
        catch (ApiException)
        {
            return null;
        }
    }

    /// <summary>按票据直连百度网盘 dlink 下载到目标文件，不走后端代理。</summary>
    private async Task<(long Size, string? Version)> DownloadBaiduTicketToFileAsync(
        JObject ticket,
        string targetPath,
        IProgress<DownloadProgress>? progress,
        CancellationToken ct)
    {
        var url = ticket.Value<string>("url")?.Trim();
        if (string.IsNullOrWhiteSpace(url)) throw new ApiException("下载地址为空");
        using var request = new HttpRequestMessage(HttpMethod.Get, url);
        var headers = ticket["headers"] as JObject;
        var userAgent = "pan.baidu.com";
        if (headers != null)
        {
            foreach (var property in headers.Properties())
            {
                if (string.Equals(property.Name, "Host", StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(property.Name, "Content-Length", StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }
                var value = property.Value?.ToString();
                if (string.IsNullOrEmpty(value)) continue;
                if (string.Equals(property.Name, "User-Agent", StringComparison.OrdinalIgnoreCase))
                {
                    userAgent = value!;
                    continue;
                }
                request.Headers.TryAddWithoutValidation(property.Name, value);
            }
        }
        request.Headers.TryAddWithoutValidation("User-Agent", userAgent);
        var expected = ticket.Value<long?>("size") is > 0 ? ticket.Value<long?>("size") : null;
        var version = ticket.Value<string>("version");
        version = string.IsNullOrWhiteSpace(version) ? null : version!.Trim();
        try
        {
            using var response = await _directHttp.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct).ConfigureAwait(false);
            if (!response.IsSuccessStatusCode)
            {
                throw new ApiException($"下载失败（HTTP {(int)response.StatusCode}）");
            }
            var total = response.Content.Headers.ContentLength is > 0 ? response.Content.Headers.ContentLength : expected;
            var dir = Path.GetDirectoryName(targetPath);
            if (!string.IsNullOrWhiteSpace(dir)) Directory.CreateDirectory(dir!);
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
            if (expected != null && received != expected)
            {
                throw new ApiException("下载校验失败：文件大小不一致");
            }
            return (received, version);
        }
        catch (ApiException)
        {
            throw;
        }
        catch (TaskCanceledException)
        {
            throw new ApiException("下载失败：请求超时");
        }
        catch (HttpRequestException ex)
        {
            throw new ApiException("下载失败：" + ex.Message);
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
        var directInfo = await TryPrepareGenericBaiduUploadAsync(new JObject
        {
            ["area"] = "netdisk",
            ["dir"] = dir ?? "",
            ["filename"] = fileName,
            ["size"] = size,
            ["overwrite"] = overwrite,
        }, ct).ConfigureAwait(false);
        if (directInfo != null)
        {
            try
            {
                var data = await UploadViaGenericBaiduDirectAsync(
                    directInfo, filePath, size, "storage/baidu/upload/complete", progress, ct).ConfigureAwait(false);
                if (data["item"] is JObject item) return ParseNetdiskItem(item);
            }
            catch (UnauthorizedException) { throw; }
            catch (OperationCanceledException) { throw; }
            catch (ApiException) { /* 回退后端分片代理 */ }
            catch (HttpRequestException) { /* 回退后端分片代理 */ }
        }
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
        var ticket = await TryGetBaiduTicketAsync(new JObject
        {
            ["area"] = "netdisk",
            ["path"] = path ?? "",
        }, ct).ConfigureAwait(false);
        if (ticket != null)
        {
            try
            {
                var (directSize, _) = await DownloadBaiduTicketToFileAsync(ticket, targetPath, progress, ct).ConfigureAwait(false);
                return directSize;
            }
            catch (UnauthorizedException)
            {
                TryDelete(targetPath);
                throw;
            }
            catch (OperationCanceledException)
            {
                TryDelete(targetPath);
                throw;
            }
            catch (ApiException)
            {
                // 直连失败回退后端代理
                TryDelete(targetPath);
            }
        }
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
