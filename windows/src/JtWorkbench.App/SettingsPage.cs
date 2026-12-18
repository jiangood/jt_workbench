using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Threading.Tasks;
using System.Windows.Forms;
using JtWorkbench.Core;

namespace JtWorkbench.App;

internal sealed class SettingsPage : UserControl
{
    private readonly JtApiClient _api;
    private readonly Label _updateStatus;
    private readonly ProgressBar _downloadProgress;
    private readonly Button _checkUpdateButton;
    private readonly Button _downloadButton;
    private string? _downloadUrl;
    private string? _downloadFileName;

    public SettingsPage(JtApiClient api, UserInfo user, Action onLogout)
    {
        _api = api;
        BackColor = Theme.Background;
        var title = new Label
        {
            Text = "账号与设置",
            Font = Theme.TitleFont,
            ForeColor = Theme.PrimaryDark,
            AutoSize = true,
            Location = new Point(18, 16),
        };
        var account = new Label
        {
            Text = $"当前账号：{user.Name} ({user.Account})",
            AutoSize = true,
            Location = new Point(20, 64),
            Font = new Font("Microsoft YaHei UI", 11f),
        };
        var server = new Label
        {
            Text = "服务地址：" + api.BaseUrl,
            AutoSize = true,
            Location = new Point(20, 96),
            ForeColor = Theme.Muted,
        };
        var version = new Label
        {
            Text = $"客户端版本：{AppInfo.Version}",
            AutoSize = true,
            Location = new Point(20, 126),
            ForeColor = Theme.Muted,
        };
        var sessionTip = new Label
        {
            Text = "登录状态长期保持：180 天内有使用自动续期；退出登录后需重新输入密码。",
            AutoSize = true,
            Location = new Point(20, 156),
            ForeColor = Theme.Muted,
        };

        _checkUpdateButton = Theme.CreateButton("检查更新");
        _checkUpdateButton.Location = new Point(20, 198);
        _checkUpdateButton.Click += async (_, _) => await CheckUpdateAsync();

        _downloadButton = Theme.CreateButton("下载并安装更新", true);
        _downloadButton.Location = new Point(120, 198);
        _downloadButton.Visible = false;
        _downloadButton.Click += async (_, _) => await DownloadUpdateAsync();

        _updateStatus = new Label
        {
            AutoSize = false,
            Location = new Point(20, 238),
            Size = new Size(680, 40),
            ForeColor = Theme.Muted,
        };

        _downloadProgress = new ProgressBar
        {
            Location = new Point(20, 282),
            Size = new Size(680, 14),
            Minimum = 0,
            Maximum = 100,
            Visible = false,
        };

        var releaseButton = Theme.CreateButton("打开 GitHub Releases");
        releaseButton.Location = new Point(20, 314);
        releaseButton.Click += (_, _) =>
        {
            try { Process.Start(new ProcessStartInfo("https://github.com/jiangood/jt_workbench/releases") { UseShellExecute = true }); }
            catch { }
        };
        var logout = Theme.CreateButton("退出登录");
        logout.Location = new Point(180, 314);
        logout.Size = new Size(130, 34);
        logout.Click += (_, _) => onLogout();

        Controls.AddRange(new Control[]
        {
            title, account, server, version, sessionTip, _checkUpdateButton, _downloadButton, _updateStatus,
            _downloadProgress, releaseButton, logout,
        });
    }

    private static bool IsNewer(string latest, string current)
    {
        static int[] Parts(string v) => v.TrimStart('v', 'V').Split('-')[0].Split('.')
            .Select(x => int.TryParse(x, out var n) ? n : 0).ToArray();
        var a = Parts(latest);
        var b = Parts(current);
        var len = Math.Max(a.Length, b.Length);
        for (var i = 0; i < len; i++)
        {
            var x = i < a.Length ? a[i] : 0;
            var y = i < b.Length ? b[i] : 0;
            if (x != y) return x > y;
        }
        return false;
    }

    private async Task CheckUpdateAsync()
    {
        _checkUpdateButton.Enabled = false;
        _downloadButton.Visible = false;
        _downloadProgress.Visible = false;
        _updateStatus.Text = "正在检查更新…";
        try
        {
            var release = await Task.Run(() => _api.GetLatestReleaseAsync());
            if (string.IsNullOrWhiteSpace(release.Version))
            {
                _updateStatus.Text = "未找到发布版本";
                return;
            }
            if (!IsNewer(release.Version, AppInfo.Version))
            {
                _updateStatus.Text = $"已是最新版本（{release.Version}）";
                return;
            }
            if (string.IsNullOrWhiteSpace(release.WindowsInstallerUrl))
            {
                _updateStatus.Text = $"发现新版本 {release.Version}，但 Release 中没有 Windows 安装包";
                return;
            }
            _updateStatus.Text = $"发现新版本 {release.Version}，可下载安装包并升级当前程序。";
            _downloadUrl = release.WindowsInstallerUrl;
            _downloadFileName = Path.GetFileName(new Uri(_downloadUrl!).LocalPath);
            if (string.IsNullOrWhiteSpace(_downloadFileName)) _downloadFileName = $"jt-workbench-{release.Version}-windows-x64-setup.exe";
            _downloadButton.Visible = true;
        }
        catch (Exception ex)
        {
            _updateStatus.Text = ex.Message;
        }
        finally
        {
            _checkUpdateButton.Enabled = true;
        }
    }

    private async Task DownloadUpdateAsync()
    {
        if (string.IsNullOrWhiteSpace(_downloadUrl) || string.IsNullOrWhiteSpace(_downloadFileName)) return;
        _downloadButton.Enabled = false;
        _checkUpdateButton.Enabled = false;
        _downloadProgress.Style = ProgressBarStyle.Marquee;
        _downloadProgress.Value = 0;
        _downloadProgress.Visible = true;
        _updateStatus.Text = "正在下载更新包…";
        try
        {
            var url = _downloadUrl!;
            var fileName = _downloadFileName!;
            var dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "JtWorkbench", "updates");
            Directory.CreateDirectory(dir);
            var target = Path.Combine(dir, fileName);
            var progress = new Progress<DownloadProgress>(p =>
            {
                if (IsDisposed) return;
                if (p.TotalBytes is { } total)
                {
                    var percent = p.Percent ?? 0;
                    _downloadProgress.Style = ProgressBarStyle.Continuous;
                    _downloadProgress.Value = Math.Max(0, Math.Min(100, (int)Math.Round(percent)));
                    _updateStatus.Text = $"正在下载更新包… {percent:0}%（{FormatBytes(p.BytesReceived)} / {FormatBytes(total)}）";
                }
                else
                {
                    _downloadProgress.Style = ProgressBarStyle.Marquee;
                    _updateStatus.Text = $"正在下载更新包… 已下载 {FormatBytes(p.BytesReceived)}";
                }
            });
            await _api.DownloadFileAsync(url, target, progress);
            _downloadProgress.Visible = false;
            _updateStatus.Text = "下载完成，正在启动安装程序…";
            try
            {
                Process.Start(new ProcessStartInfo(target, "/SILENT /SUPPRESSMSGBOXES /NORESTART /CLOSEAPPLICATIONS")
                {
                    UseShellExecute = true,
                });
                FindForm()?.Close();
            }
            catch (Exception ex)
            {
                _updateStatus.Text = "启动安装程序失败：" + ex.Message;
            }
        }
        catch (Exception ex)
        {
            _downloadProgress.Visible = false;
            _updateStatus.Text = ex is ApiException ? ex.Message : "下载失败：" + ex.Message;
        }
        finally
        {
            if (!_downloadProgress.Visible) _downloadProgress.Value = 0;
            _downloadButton.Enabled = true;
            _checkUpdateButton.Enabled = true;
        }
    }

    private static string FormatBytes(long bytes)
    {
        if (bytes < 1024) return bytes + " B";
        double value = bytes / 1024.0;
        if (value < 1024) return value.ToString("0.0") + " KB";
        value /= 1024.0;
        if (value < 1024) return value.ToString("0.0") + " MB";
        return (value / 1024.0).ToString("0.00") + " GB";
    }
}
