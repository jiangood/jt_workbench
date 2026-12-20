using System.Security.Cryptography;
using System.Text;
using Newtonsoft.Json;

namespace JtWorkbench.Core;

public sealed class FolderSyncRemoteFile
{
    public string RelativePath { get; set; } = "";
    public string RemotePath { get; set; } = "";
    public long Size { get; set; }
    public long? MTime { get; set; }
    public string? UpdateTime { get; set; }

    public string Fingerprint => $"{Size}|{MTime?.ToString() ?? ""}|{UpdateTime ?? ""}";
}

public sealed class FolderSyncDownload
{
    public FolderSyncRemoteFile File { get; set; } = new();
    public bool ReplacingExisting { get; set; }
}

public sealed class FolderSyncPlan
{
    public string RemoteDir { get; set; } = "";
    public string LocalDir { get; set; } = "";
    public List<FolderSyncDownload> Downloads { get; set; } = new();
    public List<string> DeleteFiles { get; set; } = new();
    public List<string> DeleteDirectories { get; set; } = new();
    public List<string> CreateDirectories { get; set; } = new();
    public List<FolderSyncRemoteFile> UnchangedFiles { get; set; } = new();

    public int TotalRemoteFiles => Downloads.Count + UnchangedFiles.Count;

    public bool HasChanges =>
        Downloads.Count > 0 ||
        DeleteFiles.Count > 0 ||
        DeleteDirectories.Count > 0 ||
        CreateDirectories.Count > 0;
}

public enum FolderSyncPhase
{
    DeletingFiles,
    DeletingDirectories,
    CreatingDirectories,
    Downloading,
    Completed,
}

public sealed class FolderSyncProgress
{
    public FolderSyncPhase Phase { get; set; }
    public int Completed { get; set; }
    public int Total { get; set; }
    public string Message { get; set; } = "";
}

public sealed class FolderSyncResult
{
    public int Downloaded { get; set; }
    public int DeletedFiles { get; set; }
    public int DeletedDirectories { get; set; }
    public int CreatedDirectories { get; set; }
    public int Unchanged { get; set; }
    public List<string> Failures { get; set; } = new();
}

public sealed class FolderSyncStateEntry
{
    public string RemoteFingerprint { get; set; } = "";
    public long LocalSize { get; set; }
    public long LocalWriteTicks { get; set; }
}

/// <summary>
/// 记录每个本地同步目录上次与云端一致时的状态，用于识别云端或本地后续变更。
/// 状态文件保存在 %LOCALAPPDATA%\JtWorkbench\folder-sync，不污染用户同步目录。
/// </summary>
public sealed class FolderSyncStateStore
{
    private readonly string _rootDir;

    public FolderSyncStateStore(string rootDir)
    {
        _rootDir = rootDir;
    }

    public static FolderSyncStateStore CreateDefault() => new(Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "JtWorkbench",
        "folder-sync"));

    private string StatePath(string remoteDir, string localDir)
    {
        using var sha = SHA1.Create();
        var key = (remoteDir ?? "") + "\n" + (localDir ?? "").ToLowerInvariant();
        var hash = BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(key))).Replace("-", "").ToLowerInvariant();
        return Path.Combine(_rootDir, hash + ".json");
    }

    public Dictionary<string, FolderSyncStateEntry> Load(string remoteDir, string localDir)
    {
        var result = new Dictionary<string, FolderSyncStateEntry>(StringComparer.OrdinalIgnoreCase);
        try
        {
            var path = StatePath(remoteDir, localDir);
            if (!File.Exists(path)) return result;
            var data = JsonConvert.DeserializeObject<Dictionary<string, FolderSyncStateEntry>>(File.ReadAllText(path, Encoding.UTF8));
            if (data == null) return result;
            foreach (var pair in data)
            {
                if (string.IsNullOrWhiteSpace(pair.Key) || pair.Value == null) continue;
                result[pair.Key] = pair.Value;
            }
        }
        catch
        {
            /* 状态文件损坏时按首次同步处理 */
        }
        return result;
    }

    public void Save(string remoteDir, string localDir, Dictionary<string, FolderSyncStateEntry> state)
    {
        var path = StatePath(remoteDir, localDir);
        var temp = path + ".tmp";
        try
        {
            Directory.CreateDirectory(_rootDir);
            File.WriteAllText(temp, JsonConvert.SerializeObject(state, Formatting.Indented), new UTF8Encoding(false));
            if (File.Exists(path)) File.Delete(path);
            File.Move(temp, path);
        }
        catch
        {
            TryDeleteFile(temp);
        }
    }

    private static void TryDeleteFile(string path)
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
}

/// <summary>
/// 文件夹单向同步：以云端文件夹为准，将云端目录完整镜像到本地目录。
/// 新增/变更文件下载覆盖，本地多余文件与目录删除，本地修改会被云端版本覆盖。
/// </summary>
public sealed class FolderSyncService
{
    private readonly JtApiClient _api;
    private readonly FolderSyncStateStore _stateStore;

    public FolderSyncService(JtApiClient api, FolderSyncStateStore? stateStore = null)
    {
        _api = api;
        _stateStore = stateStore ?? FolderSyncStateStore.CreateDefault();
    }

    public async Task<FolderSyncPlan> BuildPlanAsync(string remoteDir, string localDir, CancellationToken ct = default)
    {
        var remote = NormalizeRemoteDir(remoteDir);
        var local = NormalizeLocalDir(localDir);
        if (!string.IsNullOrEmpty(remote))
        {
            var stat = await _api.GetNetdiskStatAsync(remote, ct).ConfigureAwait(false);
            if (stat == null) throw new ApiException("网盘文件夹不存在：" + remote);
            if (!stat.IsDir) throw new ApiException("网盘路径不是文件夹：" + remote);
        }

        var remoteDirs = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var remoteFiles = new Dictionary<string, FolderSyncRemoteFile>(StringComparer.OrdinalIgnoreCase);
        var visitedRemoteDirs = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { remote };
        await CollectRemoteAsync(remote, "", remoteDirs, remoteFiles, visitedRemoteDirs, ct).ConfigureAwait(false);

        var localDirs = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var localFiles = new Dictionary<string, FileInfo>(StringComparer.OrdinalIgnoreCase);
        ScanLocal(local, "", localDirs, localFiles);

        var plan = new FolderSyncPlan
        {
            RemoteDir = remote,
            LocalDir = local,
        };

        foreach (var rel in localFiles.Keys.OrderBy(path => path, StringComparer.OrdinalIgnoreCase))
        {
            if (!remoteFiles.ContainsKey(rel)) plan.DeleteFiles.Add(rel);
        }
        foreach (var rel in localDirs.OrderByDescending(DirectoryDepth).ThenBy(path => path, StringComparer.OrdinalIgnoreCase))
        {
            if (!remoteDirs.Contains(rel)) plan.DeleteDirectories.Add(rel);
        }

        foreach (var rel in remoteDirs.OrderBy(DirectoryDepth).ThenBy(path => path, StringComparer.OrdinalIgnoreCase))
        {
            var full = ResolveLocalPath(local, rel);
            if (!Directory.Exists(full)) plan.CreateDirectories.Add(rel);
        }

        var state = _stateStore.Load(remote, local);
        foreach (var rel in remoteFiles.Keys.OrderBy(path => path, StringComparer.OrdinalIgnoreCase))
        {
            var file = remoteFiles[rel];
            var full = ResolveLocalPath(local, rel);
            var needsDownload = true;
            if (localFiles.TryGetValue(rel, out var localInfo) && !localDirs.Contains(rel))
            {
                if (state.TryGetValue(rel, out var entry))
                {
                    needsDownload = !(
                        string.Equals(entry.RemoteFingerprint, file.Fingerprint, StringComparison.Ordinal) &&
                        entry.LocalSize == localInfo.Length &&
                        entry.LocalWriteTicks == localInfo.LastWriteTimeUtc.Ticks);
                }
                else
                {
                    var mtimeMatches = false;
                    if (file.MTime is > 0)
                    {
                        try
                        {
                            var remoteTime = DateTimeOffset.FromUnixTimeMilliseconds(file.MTime.Value).UtcDateTime;
                            mtimeMatches = Math.Abs((localInfo.LastWriteTimeUtc - remoteTime).Ticks) <= TimeSpan.FromSeconds(2).Ticks;
                        }
                        catch
                        {
                            mtimeMatches = false;
                        }
                    }
                    needsDownload = !(localInfo.Length == file.Size && mtimeMatches);
                }
            }
            if (needsDownload)
            {
                plan.Downloads.Add(new FolderSyncDownload
                {
                    File = file,
                    ReplacingExisting = localFiles.ContainsKey(rel) || localDirs.Contains(rel),
                });
            }
            else
            {
                plan.UnchangedFiles.Add(file);
            }
        }

        return plan;
    }

    public async Task<FolderSyncResult> ExecuteAsync(
        FolderSyncPlan plan,
        IProgress<FolderSyncProgress>? progress = null,
        CancellationToken ct = default)
    {
        var result = new FolderSyncResult { Unchanged = plan.UnchangedFiles.Count };
        var local = NormalizeLocalDir(plan.LocalDir);
        Directory.CreateDirectory(local);
        var state = _stateStore.Load(plan.RemoteDir, local);

        var activePaths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var file in plan.UnchangedFiles) activePaths.Add(file.RelativePath);
        foreach (var download in plan.Downloads) activePaths.Add(download.File.RelativePath);
        foreach (var key in state.Keys.Where(key => !activePaths.Contains(key)).ToList()) state.Remove(key);

        foreach (var file in plan.UnchangedFiles)
        {
            var full = ResolveLocalPath(local, file.RelativePath);
            if (!File.Exists(full)) continue;
            var info = new FileInfo(full);
            state[file.RelativePath] = new FolderSyncStateEntry
            {
                RemoteFingerprint = file.Fingerprint,
                LocalSize = info.Length,
                LocalWriteTicks = info.LastWriteTimeUtc.Ticks,
            };
        }

        var totalOps = plan.DeleteFiles.Count + plan.DeleteDirectories.Count + plan.CreateDirectories.Count + plan.Downloads.Count;
        var completed = 0;

        void Report(FolderSyncPhase phase, string message) =>
            progress?.Report(new FolderSyncProgress
            {
                Phase = phase,
                Completed = completed,
                Total = totalOps,
                Message = message,
            });

        try
        {
            foreach (var rel in plan.DeleteFiles)
            {
                ct.ThrowIfCancellationRequested();
                try
                {
                    var full = ResolveLocalPath(local, rel);
                    if (File.Exists(full)) File.Delete(full);
                    result.DeletedFiles++;
                }
                catch (Exception ex) when (ex is not UnauthorizedException && ex is not OperationCanceledException)
                {
                    result.Failures.Add($"删除文件失败 {rel}：{ex.Message}");
                }
                completed++;
                Report(FolderSyncPhase.DeletingFiles, $"已删除本地多余文件：{rel}");
            }

            foreach (var rel in plan.DeleteDirectories)
            {
                ct.ThrowIfCancellationRequested();
                try
                {
                    var full = ResolveLocalPath(local, rel);
                    if (Directory.Exists(full)) Directory.Delete(full, true);
                    result.DeletedDirectories++;
                }
                catch (Exception ex) when (ex is not UnauthorizedException && ex is not OperationCanceledException)
                {
                    result.Failures.Add($"删除目录失败 {rel}：{ex.Message}");
                }
                completed++;
                Report(FolderSyncPhase.DeletingDirectories, $"已删除本地多余目录：{rel}");
            }

            foreach (var rel in plan.CreateDirectories)
            {
                ct.ThrowIfCancellationRequested();
                try
                {
                    Directory.CreateDirectory(ResolveLocalPath(local, rel));
                    result.CreatedDirectories++;
                }
                catch (Exception ex) when (ex is not UnauthorizedException && ex is not OperationCanceledException)
                {
                    result.Failures.Add($"创建目录失败 {rel}：{ex.Message}");
                }
                completed++;
                Report(FolderSyncPhase.CreatingDirectories, $"已创建本地目录：{rel}");
            }

            var downloadIndex = 0;
            foreach (var download in plan.Downloads)
            {
                downloadIndex++;
                ct.ThrowIfCancellationRequested();
                var file = download.File;
                var target = ResolveLocalPath(local, file.RelativePath);
                var parent = Path.GetDirectoryName(target);
                if (!string.IsNullOrEmpty(parent)) Directory.CreateDirectory(parent!);
                var temp = target + ".jtsync-" + Guid.NewGuid().ToString("N") + ".part";
                Report(FolderSyncPhase.Downloading, $"正在下载 ({downloadIndex}/{plan.Downloads.Count})：{file.RelativePath}");
                try
                {
                    var fileProgress = new Progress<DownloadProgress>(p =>
                    {
                        var pct = p.Percent is { } value ? $" {Math.Round(value):0}%" : "";
                        progress?.Report(new FolderSyncProgress
                        {
                            Phase = FolderSyncPhase.Downloading,
                            Completed = completed,
                            Total = totalOps,
                            Message = $"正在下载 ({downloadIndex}/{plan.Downloads.Count})：{file.RelativePath}{pct}",
                        });
                    });
                    await _api.DownloadNetdiskToFileAsync(file.RemotePath, temp, fileProgress, ct).ConfigureAwait(false);
                    if (File.Exists(target)) File.Delete(target);
                    File.Move(temp, target);
                    if (file.MTime is > 0)
                    {
                        try
                        {
                            File.SetLastWriteTimeUtc(target, DateTimeOffset.FromUnixTimeMilliseconds(file.MTime.Value).UtcDateTime);
                        }
                        catch
                        {
                            /* 忽略时间戳设置失败 */
                        }
                    }
                    var info = new FileInfo(target);
                    state[file.RelativePath] = new FolderSyncStateEntry
                    {
                        RemoteFingerprint = file.Fingerprint,
                        LocalSize = info.Length,
                        LocalWriteTicks = info.LastWriteTimeUtc.Ticks,
                    };
                    result.Downloaded++;
                }
                catch (UnauthorizedException)
                {
                    TryDeleteFile(temp);
                    throw;
                }
                catch (OperationCanceledException)
                {
                    TryDeleteFile(temp);
                    throw;
                }
                catch (Exception ex)
                {
                    TryDeleteFile(temp);
                    result.Failures.Add($"下载失败 {file.RelativePath}：{ex.Message}");
                }
                completed++;
                Report(FolderSyncPhase.Downloading, $"已完成 ({downloadIndex}/{plan.Downloads.Count})：{file.RelativePath}");
            }

            var summary = result.Failures.Count == 0
                ? "同步完成"
                : $"同步完成，但有 {result.Failures.Count} 项失败";
            Report(FolderSyncPhase.Completed, summary);
            return result;
        }
        finally
        {
            _stateStore.Save(plan.RemoteDir, local, state);
        }
    }

    private async Task CollectRemoteAsync(
        string apiDir,
        string relativeDir,
        HashSet<string> dirs,
        Dictionary<string, FolderSyncRemoteFile> files,
        HashSet<string> visitedDirs,
        CancellationToken ct)
    {
        var entries = await _api.GetNetdiskListAsync(apiDir, ct).ConfigureAwait(false);
        foreach (var entry in entries)
        {
            var name = (entry.Name ?? "").Trim();
            ValidateRemoteName(name);
            var rel = string.IsNullOrEmpty(relativeDir) ? name : relativeDir + "/" + name;
            var fallbackPath = string.IsNullOrEmpty(apiDir) ? name : apiDir + "/" + name;
            var remotePath = string.IsNullOrWhiteSpace(entry.Path) ? fallbackPath : entry.Path!.Replace('\\', '/').Trim('/');
            if (entry.IsDir)
            {
                dirs.Add(rel);
                if (!visitedDirs.Add(remotePath)) continue;
                await CollectRemoteAsync(remotePath, rel, dirs, files, visitedDirs, ct).ConfigureAwait(false);
            }
            else
            {
                files[rel] = new FolderSyncRemoteFile
                {
                    RelativePath = rel,
                    RemotePath = remotePath,
                    Size = entry.Size,
                    MTime = entry.MTime,
                    UpdateTime = entry.UpdateTime,
                };
            }
        }
    }

    private static void ScanLocal(
        string localRoot,
        string relativeDir,
        HashSet<string> dirs,
        Dictionary<string, FileInfo> files)
    {
        var currentDir = string.IsNullOrEmpty(relativeDir)
            ? localRoot
            : ResolveLocalPath(localRoot, relativeDir);
        if (!Directory.Exists(currentDir)) return;
        foreach (var sub in Directory.EnumerateDirectories(currentDir))
        {
            var name = Path.GetFileName(sub);
            var rel = string.IsNullOrEmpty(relativeDir) ? name : relativeDir + "/" + name;
            var attributes = File.GetAttributes(sub);
            if ((attributes & FileAttributes.ReparsePoint) != 0) continue;
            dirs.Add(rel);
            ScanLocal(localRoot, rel, dirs, files);
        }
        foreach (var file in Directory.EnumerateFiles(currentDir))
        {
            var name = Path.GetFileName(file);
            var rel = string.IsNullOrEmpty(relativeDir) ? name : relativeDir + "/" + name;
            files[rel] = new FileInfo(file);
        }
    }

    private static string NormalizeRemoteDir(string? dir)
    {
        var normalized = (dir ?? "").Replace('\\', '/').Trim();
        var parts = normalized.Split(new[] { '/' }, StringSplitOptions.RemoveEmptyEntries);
        foreach (var part in parts)
        {
            if (part == "." || part == "..") throw new ApiException("网盘路径不合法：" + dir);
        }
        return string.Join("/", parts);
    }

    private static string NormalizeLocalDir(string? dir)
    {
        var trimmed = (dir ?? "").Trim().Trim('"');
        if (string.IsNullOrWhiteSpace(trimmed)) throw new ApiException("请选择本地同步文件夹");
        string full;
        try
        {
            full = Path.GetFullPath(trimmed);
        }
        catch (Exception ex)
        {
            throw new ApiException("本地文件夹路径不合法：" + ex.Message);
        }
        var pathRoot = Path.GetPathRoot(full) ?? "";
        if (string.Equals(full.TrimEnd('\\', '/'), pathRoot.TrimEnd('\\', '/'), StringComparison.OrdinalIgnoreCase))
        {
            throw new ApiException("不能将磁盘根目录作为本地同步文件夹，请选择子文件夹");
        }
        return full.TrimEnd('\\', '/');
    }

    private static string ResolveLocalPath(string localRoot, string relativePath)
    {
        var current = localRoot;
        foreach (var segment in relativePath.Split(new[] { '/' }, StringSplitOptions.RemoveEmptyEntries))
        {
            ValidateRemoteName(segment);
            current = Path.Combine(current, segment);
        }
        var full = Path.GetFullPath(current);
        var rootWithSep = localRoot.EndsWith(Path.DirectorySeparatorChar.ToString())
            ? localRoot
            : localRoot + Path.DirectorySeparatorChar;
        if (!string.Equals(full, localRoot, StringComparison.OrdinalIgnoreCase) &&
            !full.StartsWith(rootWithSep, StringComparison.OrdinalIgnoreCase))
        {
            throw new ApiException("同步路径越界：" + relativePath);
        }
        return full;
    }

    private static void ValidateRemoteName(string name)
    {
        if (string.IsNullOrWhiteSpace(name) || name == "." || name == "..") throw new ApiException("文件名不合法：" + name);
        if (name.IndexOfAny(new[] { '/', '\\', ':', '*', '?', '"', '<', '>', '|' }) >= 0 || name.Any(char.IsControl))
        {
            throw new ApiException("文件名包含不支持的字符：" + name);
        }
    }

    private static int DirectoryDepth(string relativePath) =>
        string.IsNullOrEmpty(relativePath) ? 0 : relativePath.Count(ch => ch == '/');

    private static void TryDeleteFile(string path)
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
}
