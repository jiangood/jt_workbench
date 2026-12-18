using System.Security.Cryptography;
using System.Text;

namespace JtWorkbench.App;

internal sealed class SessionStore
{
    private readonly string _filePath;

    public SessionStore()
    {
        var dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "JtWorkbench");
        Directory.CreateDirectory(dir);
        _filePath = Path.Combine(dir, "session.dat");
    }

    public string? Load()
    {
        try
        {
            if (!File.Exists(_filePath)) return null;
            var encrypted = Convert.FromBase64String(File.ReadAllText(_filePath, Encoding.UTF8));
            var plain = ProtectedData.Unprotect(encrypted, null, DataProtectionScope.CurrentUser);
            var token = Encoding.UTF8.GetString(plain).Trim();
            return string.IsNullOrEmpty(token) ? null : token;
        }
        catch
        {
            return null;
        }
    }

    public void Save(string token)
    {
        try
        {
            var plain = Encoding.UTF8.GetBytes(token);
            var encrypted = ProtectedData.Protect(plain, null, DataProtectionScope.CurrentUser);
            File.WriteAllText(_filePath, Convert.ToBase64String(encrypted), Encoding.UTF8);
        }
        catch
        {
            /* 写入失败不阻塞使用，仅本次会话内有效 */
        }
    }

    public void Clear()
    {
        try { if (File.Exists(_filePath)) File.Delete(_filePath); } catch { }
    }
}
