using System;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using Newtonsoft.Json;

namespace JtWorkbench.Core;

public sealed class MusicCacheEntry
{
    public string MusicId { get; set; } = "";
    public string? Version { get; set; }
    public long Size { get; set; }
    public long CachedAt { get; set; }
    public string FileName { get; set; } = "";
}

/// <summary>
/// 音乐离线缓存：存放在 %LOCALAPPDATA%\JtWorkbench\music。
/// 未下载的歌曲可在线流媒体播放；缓存用于离线收听，支持更新检测和删除本地缓存。
/// </summary>
public sealed class MusicCacheStore
{
    private readonly string _rootDir;

    public MusicCacheStore(string rootDir)
    {
        _rootDir = Path.GetFullPath(rootDir);
    }

    public string RootDirectory => _rootDir;

    public static MusicCacheStore CreateDefault() => new MusicCacheStore(Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "JtWorkbench",
        "music"));

    private string GetMetaPath(string musicId) => Path.Combine(_rootDir, SafeId(musicId) + ".meta.json");

    public string? GetAudioPath(string musicId)
    {
        var entry = GetCached(musicId);
        if (entry == null) return null;
        var path = Path.Combine(_rootDir, entry.FileName);
        return File.Exists(path) && new FileInfo(path).Length > 0 ? path : null;
    }

    public bool IsCached(string musicId) => GetAudioPath(musicId) != null;

    public MusicCacheEntry? GetCached(string musicId)
    {
        MusicCacheEntry? meta = null;
        try
        {
            var metaPath = GetMetaPath(musicId);
            if (File.Exists(metaPath))
            {
                meta = JsonConvert.DeserializeObject<MusicCacheEntry>(File.ReadAllText(metaPath, Encoding.UTF8));
            }
        }
        catch
        {
            /* 元数据损坏时仍尝试按前缀查找本地音频 */
        }
        var fileName = string.IsNullOrWhiteSpace(meta?.FileName) ? null : meta!.FileName;
        if (fileName == null)
        {
            if (!Directory.Exists(_rootDir)) return null;
            var prefix = SafeId(musicId) + ".";
            foreach (var file in Directory.GetFiles(_rootDir))
            {
                var name = Path.GetFileName(file);
                if (!name.StartsWith(prefix, StringComparison.Ordinal)) continue;
                if (name.EndsWith(".meta.json", StringComparison.OrdinalIgnoreCase) ||
                    name.EndsWith(".part", StringComparison.OrdinalIgnoreCase) ||
                    name.EndsWith(".lrc", StringComparison.OrdinalIgnoreCase) ||
                    name.EndsWith(".lrc.version", StringComparison.OrdinalIgnoreCase) ||
                    name.IndexOf(".lrc.tmp-", StringComparison.OrdinalIgnoreCase) >= 0 ||
                    name.IndexOf(".download-", StringComparison.OrdinalIgnoreCase) >= 0 ||
                    name.IndexOf(".tmp-", StringComparison.OrdinalIgnoreCase) >= 0)
                {
                    continue;
                }
                fileName = name;
                break;
            }
        }
        if (fileName == null) return null;
        var path = Path.Combine(_rootDir, fileName);
        if (!File.Exists(path) || new FileInfo(path).Length <= 0) return null;
        return new MusicCacheEntry
        {
            MusicId = musicId,
            Version = string.IsNullOrWhiteSpace(meta?.Version) ? null : meta!.Version,
            Size = new FileInfo(path).Length,
            CachedAt = meta?.CachedAt ?? 0,
            FileName = fileName,
        };
    }

    public string? ReadLyric(string musicId)
    {
        var path = Path.Combine(_rootDir, SafeId(musicId) + ".lrc");
        return File.Exists(path) ? File.ReadAllText(path, Encoding.UTF8) : null;
    }

    public string? GetLyricVersion(string musicId)
    {
        var path = Path.Combine(_rootDir, SafeId(musicId) + ".lrc.version");
        if (!File.Exists(path)) return null;
        var text = File.ReadAllText(path, Encoding.UTF8).Trim();
        return string.IsNullOrWhiteSpace(text) ? null : text;
    }

    public void CommitLyric(string musicId, string text, string? version = null)
    {
        if (string.IsNullOrWhiteSpace(text)) throw new InvalidDataException("歌词内容为空");
        Directory.CreateDirectory(_rootDir);
        var target = Path.Combine(_rootDir, SafeId(musicId) + ".lrc");
        var tmp = target + ".tmp-" + Guid.NewGuid().ToString("N");
        try
        {
            File.WriteAllText(tmp, text, new UTF8Encoding(false));
            if (File.Exists(target))
            {
                try { File.Replace(tmp, target, null); }
                catch { File.Delete(target); File.Move(tmp, target); }
            }
            else File.Move(tmp, target);
        }
        finally
        {
            if (File.Exists(tmp)) TryDeleteFile(tmp);
        }
        var versionPath = Path.Combine(_rootDir, SafeId(musicId) + ".lrc.version");
        if (string.IsNullOrWhiteSpace(version))
        {
            if (File.Exists(versionPath)) TryDeleteFile(versionPath);
        }
        else
        {
            File.WriteAllText(versionPath, version!.Trim(), new UTF8Encoding(false));
        }
    }

    public void RemoveLyric(string musicId)
    {
        TryDeleteFile(Path.Combine(_rootDir, SafeId(musicId) + ".lrc"));
        TryDeleteFile(Path.Combine(_rootDir, SafeId(musicId) + ".lrc.version"));
    }

    public static bool IsStale(MusicCacheEntry? cached, string? remoteVersion)
    {
        if (cached == null) return false;
        if (string.IsNullOrWhiteSpace(cached.Version) || string.IsNullOrWhiteSpace(remoteVersion)) return false;
        return !string.Equals(cached.Version, remoteVersion, StringComparison.Ordinal);
    }

    public static string ResolveExtension(string? format, string? filename)
    {
        var candidates = new[] { format, filename == null ? null : Path.GetExtension(filename) };
        foreach (var raw in candidates)
        {
            var ext = NormalizeExtension(raw);
            if (ext != null) return ext;
        }
        return "audio";
    }

    public string CreateTempPath(string musicId)
    {
        Directory.CreateDirectory(_rootDir);
        return Path.Combine(_rootDir, SafeId(musicId) + ".download-" + Guid.NewGuid().ToString("N"));
    }

    /// <summary>可续传的固定分片临时文件；按远端版本区分，版本变化时不会拼接旧数据。</summary>
    public string CreatePartialPath(string musicId, string? version)
    {
        Directory.CreateDirectory(_rootDir);
        var versionPart = ShortVersion(version);
        return Path.Combine(_rootDir, SafeId(musicId) + "." + versionPart + ".part");
    }

    public MusicCacheEntry Commit(string musicId, string tempPath, string? version, string? extension = null)
    {
        if (!File.Exists(tempPath) || new FileInfo(tempPath).Length <= 0)
        {
            throw new InvalidDataException("下载的文件为空");
        }
        Directory.CreateDirectory(_rootDir);
        var ext = NormalizeExtension(extension) ?? "audio";
        var fileName = SafeId(musicId) + "." + ext;
        var target = Path.Combine(_rootDir, fileName);

        try
        {
            if (File.Exists(target))
            {
                try
                {
                    File.Replace(tempPath, target, null);
                }
                catch
                {
                    File.Delete(target);
                    File.Move(tempPath, target);
                }
            }
            else
            {
                File.Move(tempPath, target);
            }
        }
        catch (Exception ex)
        {
            throw new InvalidDataException("保存音乐缓存失败：" + ex.Message, ex);
        }

        var prefix = SafeId(musicId) + ".";
        try
        {
            foreach (var file in Directory.GetFiles(_rootDir))
            {
                var name = Path.GetFileName(file);
                if (!name.StartsWith(prefix, StringComparison.Ordinal)) continue;
                if (string.Equals(name, fileName, StringComparison.Ordinal)) continue;
                if (name.EndsWith(".meta.json", StringComparison.OrdinalIgnoreCase)) continue;
                if (name.EndsWith(".lrc", StringComparison.OrdinalIgnoreCase)) continue;
                if (name.EndsWith(".lrc.version", StringComparison.OrdinalIgnoreCase)) continue;
                if (name.EndsWith(".part", StringComparison.OrdinalIgnoreCase))
                {
                    TryDeleteFile(file);
                    continue;
                }
                if (name.IndexOf(".download-", StringComparison.OrdinalIgnoreCase) >= 0) continue;
                TryDeleteFile(file);
            }
        }
        catch
        {
            /* 清理旧扩展名缓存失败不影响新缓存 */
        }

        var entry = new MusicCacheEntry
        {
            MusicId = musicId,
            Version = string.IsNullOrWhiteSpace(version) ? null : version!.Trim(),
            Size = new FileInfo(target).Length,
            CachedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
            FileName = fileName,
        };
        WriteMeta(musicId, entry);
        return entry;
    }

    public void Remove(string musicId)
    {
        if (!Directory.Exists(_rootDir)) return;
        var prefix = SafeId(musicId) + ".";
        try
        {
            foreach (var file in Directory.GetFiles(_rootDir))
            {
                if (Path.GetFileName(file).StartsWith(prefix, StringComparison.Ordinal)) TryDeleteFile(file);
            }
        }
        catch
        {
            /* 忽略清理失败 */
        }
    }

    private void WriteMeta(string musicId, MusicCacheEntry entry)
    {
        try
        {
            var metaPath = GetMetaPath(musicId);
            var tmp = metaPath + ".tmp-" + Guid.NewGuid().ToString("N");
            File.WriteAllText(tmp, JsonConvert.SerializeObject(entry), new UTF8Encoding(false));
            if (File.Exists(metaPath))
            {
                try
                {
                    File.Replace(tmp, metaPath, null);
                }
                catch
                {
                    File.Delete(metaPath);
                    File.Move(tmp, metaPath);
                }
            }
            else
            {
                File.Move(tmp, metaPath);
            }
        }
        catch
        {
            /* 元数据写入失败不影响本地缓存正文使用（版本信息按未知处理） */
        }
    }

    private static string? NormalizeExtension(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return null;
        var ext = raw!.Trim().TrimStart('.').ToLowerInvariant();
        if (ext.Length == 0 || ext.Length > 8) return null;
        foreach (var ch in ext)
        {
            if (!((ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9'))) return null;
        }
        return ext;
    }

    private static void TryDeleteFile(string path)
    {
        try
        {
            if (File.Exists(path)) File.Delete(path);
        }
        catch
        {
            /* 忽略删除失败 */
        }
    }

    private static string ShortVersion(string? version)
    {
        if (string.IsNullOrWhiteSpace(version)) return "noversion";
        using var sha = SHA1.Create();
        var bytes = sha.ComputeHash(Encoding.UTF8.GetBytes(version!));
        var sb = new StringBuilder(12);
        for (var i = 0; i < 6 && i < bytes.Length; i++) sb.Append(bytes[i].ToString("x2"));
        return sb.ToString();
    }

    private static string SafeId(string bookId)
    {
        if (string.IsNullOrEmpty(bookId)) return "_";
        var sb = new StringBuilder(bookId.Length);
        foreach (var ch in bookId)
        {
            sb.Append(char.IsLetterOrDigit(ch) || ch == '-' || ch == '_' ? ch : '_');
        }
        return sb.Length == 0 ? "_" : sb.ToString();
    }
}
