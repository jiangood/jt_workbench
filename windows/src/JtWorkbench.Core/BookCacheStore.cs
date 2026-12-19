using System;
using System.IO;
using System.IO.Compression;
using System.Text;
using Newtonsoft.Json;

namespace JtWorkbench.Core;

public sealed class BookCacheEntry
{
    public string BookId { get; set; } = "";
    public string? Version { get; set; }
    public long Size { get; set; }
    public long CachedAt { get; set; }
}

/// <summary>
/// 书籍整本离线缓存：存放在 %LOCALAPPDATA%\JtWorkbench\books，
/// 每本书一个 epub/pdf 文件与 version 元数据，支持手动下载、更新检测和删除。
/// </summary>
public sealed class BookCacheStore
{
    private readonly string _rootDir;

    public BookCacheStore(string rootDir)
    {
        _rootDir = Path.GetFullPath(rootDir);
    }

    public string RootDirectory => _rootDir;

    public static BookCacheStore CreateDefault() => new BookCacheStore(Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "JtWorkbench",
        "books"));

    public string GetEpubPath(string bookId) => Path.Combine(_rootDir, SafeId(bookId) + ".epub");

    public string GetPdfPath(string bookId) => Path.Combine(_rootDir, SafeId(bookId) + ".pdf");

    public string GetBookPath(string bookId, string? format) =>
        string.Equals(format, "pdf", StringComparison.OrdinalIgnoreCase) ? GetPdfPath(bookId) : GetEpubPath(bookId);

    public string? GetExistingPath(string bookId)
    {
        var epub = GetEpubPath(bookId);
        if (File.Exists(epub) && new FileInfo(epub).Length > 0) return epub;
        var pdf = GetPdfPath(bookId);
        if (File.Exists(pdf) && new FileInfo(pdf).Length > 0) return pdf;
        return null;
    }

    public string GetImageDir(string bookId) => Path.Combine(_rootDir, SafeId(bookId) + "_images");

    private string GetMetaPath(string bookId) => Path.Combine(_rootDir, SafeId(bookId) + ".meta.json");

    public bool IsCached(string bookId) => GetExistingPath(bookId) != null;

    public BookCacheEntry? GetCached(string bookId)
    {
        var existingPath = GetExistingPath(bookId);
        if (existingPath == null) return null;
        BookCacheEntry? meta = null;
        try
        {
            var metaPath = GetMetaPath(bookId);
            if (File.Exists(metaPath))
            {
                meta = JsonConvert.DeserializeObject<BookCacheEntry>(File.ReadAllText(metaPath, Encoding.UTF8));
            }
        }
        catch
        {
            /* 元数据损坏时仍按已缓存正文处理 */
        }
        return new BookCacheEntry
        {
            BookId = bookId,
            Version = string.IsNullOrWhiteSpace(meta?.Version) ? null : meta!.Version,
            Size = new FileInfo(existingPath).Length,
            CachedAt = meta?.CachedAt ?? 0,
        };
    }

    public static bool IsStale(BookCacheEntry? cached, string? remoteVersion)
    {
        if (cached == null) return false;
        if (string.IsNullOrWhiteSpace(cached.Version) || string.IsNullOrWhiteSpace(remoteVersion)) return false;
        return !string.Equals(cached.Version, remoteVersion, StringComparison.Ordinal);
    }

    public string CreateTempPath(string bookId)
    {
        Directory.CreateDirectory(_rootDir);
        return Path.Combine(_rootDir, SafeId(bookId) + ".download-" + Guid.NewGuid().ToString("N"));
    }

    public BookCacheEntry Commit(string bookId, string tempPath, string? version, string? format = null)
    {
        if (!File.Exists(tempPath) || new FileInfo(tempPath).Length <= 0)
        {
            throw new InvalidDataException("下载的文件为空");
        }
        var normalized = string.Equals(format, "pdf", StringComparison.OrdinalIgnoreCase) ? "pdf" : "epub";
        if (normalized == "pdf")
        {
            byte[] header = new byte[5];
            int read;
            using (var stream = File.OpenRead(tempPath)) read = stream.Read(header, 0, header.Length);
            var text = Encoding.ASCII.GetString(header, 0, Math.Max(0, read));
            if (!text.StartsWith("%PDF-", StringComparison.Ordinal))
            {
                throw new InvalidDataException("下载的文件不是有效的 PDF");
            }
        }
        else
        {
            try
            {
                using var zip = ZipFile.OpenRead(tempPath);
                if (zip.GetEntry("META-INF/container.xml") == null)
                {
                    throw new InvalidDataException("下载的文件不是有效的 EPUB");
                }
            }
            catch (InvalidDataException)
            {
                throw;
            }
            catch (Exception ex)
            {
                throw new InvalidDataException("下载的文件不是有效的 EPUB", ex);
            }
        }

        Directory.CreateDirectory(_rootDir);
        var target = GetBookPath(bookId, normalized);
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
        var other = normalized == "pdf" ? GetEpubPath(bookId) : GetPdfPath(bookId);
        TryDeleteFile(other);

        var entry = new BookCacheEntry
        {
            BookId = bookId,
            Version = string.IsNullOrWhiteSpace(version) ? null : version!.Trim(),
            Size = new FileInfo(target).Length,
            CachedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
        };
        WriteMeta(bookId, entry);
        return entry;
    }

    public void Remove(string bookId)
    {
        TryDeleteFile(GetEpubPath(bookId));
        TryDeleteFile(GetPdfPath(bookId));
        TryDeleteFile(GetMetaPath(bookId));
        try
        {
            var dir = GetImageDir(bookId);
            if (Directory.Exists(dir)) Directory.Delete(dir, true);
        }
        catch
        {
            /* 清理图片缓存失败不影响正文缓存删除 */
        }
        try
        {
            if (!Directory.Exists(_rootDir)) return;
            var prefix = SafeId(bookId) + ".";
            foreach (var file in Directory.GetFiles(_rootDir))
            {
                var name = Path.GetFileName(file);
                if (name.StartsWith(prefix, StringComparison.Ordinal) &&
                    (name.IndexOf(".download-", StringComparison.Ordinal) >= 0))
                {
                    TryDeleteFile(file);
                }
            }
        }
        catch
        {
            /* 忽略清理临时文件失败 */
        }
    }

    public static string FormatSize(long bytes)
    {
        if (bytes < 1024) return bytes + " B";
        if (bytes < 1024 * 1024) return (bytes / 1024.0).ToString("0") + " KB";
        return (bytes / (1024.0 * 1024.0)).ToString("0.0") + " MB";
    }

    private void WriteMeta(string bookId, BookCacheEntry entry)
    {
        try
        {
            var metaPath = GetMetaPath(bookId);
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
