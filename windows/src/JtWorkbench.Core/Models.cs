using System.Security.Cryptography;
using System.Text;

namespace JtWorkbench.Core;

public static class PasswordCodec
{
    /// <summary>
    /// 与后端 open_admin.core.utils.encode_web_password 保持一致：
    /// 按 Unicode 码点顺序做 (codePoint + index + 2) &amp; 0xFF 后 Base64。
    /// </summary>
    public static string Encode(string plain)
    {
        plain ??= "";
        var bytes = new List<byte>(plain.Length);
        var index = 0;
        for (var i = 0; i < plain.Length; i++)
        {
            int codePoint;
            if (char.IsHighSurrogate(plain[i]) && i + 1 < plain.Length && char.IsLowSurrogate(plain[i + 1]))
            {
                codePoint = char.ConvertToUtf32(plain[i], plain[i + 1]);
                i++;
            }
            else
            {
                codePoint = plain[i];
            }
            bytes.Add((byte)((codePoint + index + 2) & 0xFF));
            index++;
        }
        return Convert.ToBase64String(bytes.ToArray());
    }
}

public sealed class ApiException : Exception
{
    public int Code { get; }

    public ApiException(string message, int code = 500) : base(message)
    {
        Code = code;
    }
}

public sealed class UnauthorizedException : Exception
{
    public UnauthorizedException() : base("登录已过期，请重新登录") { }
}

public sealed class UserInfo
{
    public string Id { get; set; } = "";
    public string Name { get; set; } = "";
    public string Account { get; set; } = "";
    public List<string> Permissions { get; set; } = new();

    public bool HasPermission(string code) =>
        Permissions != null && (Permissions.Contains("*") || Permissions.Contains(code));
}

public sealed class NoteFolder
{
    public string Id { get; set; } = "";
    public string Name { get; set; } = "";
}

public sealed class NoteItem
{
    public string Id { get; set; } = "";
    public string Title { get; set; } = "";
    public string? Content { get; set; }
    public string? FolderId { get; set; }
    public string? FolderName { get; set; }
    public bool Encrypted { get; set; }
    public bool Starred { get; set; }
    public string? DeletedAt { get; set; }
    public string? UpdateTime { get; set; }
    public string? CreateTime { get; set; }
}

public sealed class ReminderItem
{
    public string Id { get; set; } = "";
    public string Title { get; set; } = "";
    public string? Description { get; set; }
    public string? Type { get; set; }
    public bool Lunar { get; set; }
    public int? LunarMonth { get; set; }
    public int? LunarDay { get; set; }
    public bool LunarLeap { get; set; }
    public string? EventDate { get; set; }
    public int? RemindOffsets { get; set; }
    public string? RemindOffsetsJson { get; set; }
    public string? RemindAt { get; set; }
    public bool Enabled { get; set; } = true;
    public string? Status { get; set; }
    public int? CountdownDays { get; set; }
    public string? NextOccurrenceDate { get; set; }
    public string? LastError { get; set; }
}

public sealed class BookItem
{
    public string Id { get; set; } = "";
    public string Title { get; set; } = "";
    public string? Status { get; set; }
    public int Progress { get; set; }
    public string? Format { get; set; }
    public string? Filename { get; set; }
    public long? Size { get; set; }
    public long? LastReadAt { get; set; }
    public string? UpdateTime { get; set; }
    public string? Version { get; set; }
    public string? NetdiskPath { get; set; }

    public bool IsPdf =>
        string.Equals(Format, "pdf", StringComparison.OrdinalIgnoreCase) ||
        (Filename ?? "").EndsWith(".pdf", StringComparison.OrdinalIgnoreCase);
}

public static class NetdiskBookHelper
{
    public static bool IsEpubName(string? name) =>
        !string.IsNullOrWhiteSpace(name) &&
        !name!.StartsWith(".") &&
        name.EndsWith(".epub", StringComparison.OrdinalIgnoreCase);

    /// <summary>网盘 EPUB 的稳定本地缓存 key，避免中文或同名路径安全化后冲突。</summary>
    public static string IdForPath(string path)
    {
        using var sha = SHA1.Create();
        var hash = sha.ComputeHash(Encoding.UTF8.GetBytes(path ?? ""));
        var sb = new StringBuilder("netdisk-", 8 + hash.Length * 2);
        foreach (var b in hash) sb.Append(b.ToString("x2"));
        return sb.ToString();
    }

    public static BookItem ToEpubBookItem(NetdiskItem item)
    {
        var name = item?.Name ?? "";
        var title = IsEpubName(name) ? name.Substring(0, name.Length - 5) : name;
        if (string.IsNullOrWhiteSpace(title)) title = name;
        return new BookItem
        {
            Id = IdForPath(item?.Path ?? ""),
            Title = title,
            Status = "reading",
            Progress = 0,
            Format = "epub",
            Filename = name,
            Size = item?.Size,
            UpdateTime = item?.UpdateTime,
            Version = $"{item?.Size}:{item?.UpdateTime}:{item?.MTime}",
            NetdiskPath = item?.Path,
        };
    }
}

public sealed class DownloadedBook
{
    public string? Version { get; set; }
    public long Size { get; set; }
}

public sealed class NetdiskItem
{
    public string Path { get; set; } = "";
    public string Name { get; set; } = "";
    public bool IsDir { get; set; }
    public long Size { get; set; }
    public long? MTime { get; set; }
    public string? UpdateTime { get; set; }
}

public sealed class ReleaseInfo
{
    public string Version { get; set; } = "";
    public string HtmlUrl { get; set; } = "";
    public string? WindowsInstallerUrl { get; set; }
    public string? ApkUrl { get; set; }
}

public sealed class ZsxqTopicItem
{
    public string Id { get; set; } = "";
    public string TopicId { get; set; } = "";
    public string? GroupId { get; set; }
    public string? Author { get; set; }
    public string? Digest { get; set; }
    public string? ArticleTitle { get; set; }
    public string? ArticleContent { get; set; }
    public string? SourceCreateTime { get; set; }
    public string? Type { get; set; }
    public string? Images { get; set; }
}

public sealed class ZsxqColumnItem
{
    public string Id { get; set; } = "";
    public string ColumnId { get; set; } = "";
    public string? GroupId { get; set; }
    public string Name { get; set; } = "";
    public string? Description { get; set; }
    public int TopicsCount { get; set; }
    public string? CoverUrl { get; set; }
}

public sealed class ZsxqColumnTocItem
{
    public string Id { get; set; } = "";
    public string? Title { get; set; }
    public string? SourceCreateTime { get; set; }
}
