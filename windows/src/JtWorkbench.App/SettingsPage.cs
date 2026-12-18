using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Linq;
using System.Threading.Tasks;
using System.Windows.Forms;
using JtWorkbench.Core;

namespace JtWorkbench.App;

internal sealed class SettingsPage : UserControl
{
    private const int NominalCardWidth = 680;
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

        var root = new Panel
        {
            Dock = DockStyle.Fill,
            BackColor = Theme.Background,
            AutoScroll = true,
            Padding = new Padding(0, 0, 0, 12),
        };

        // ---- 账号卡片 ----
        var accountCard = new CardPanel
        {
            Dock = DockStyle.Top,
            Height = 164,
            CornerRadius = 12,
            Padding = new Padding(0),
            Size = new Size(NominalCardWidth, 164),
        };
        var avatar = new AvatarPanel
        {
            Location = new Point(22, 22),
            Size = new Size(54, 54),
            BackColor = Color.Transparent,
            Text = InitialOf(string.IsNullOrWhiteSpace(user.Name) ? user.Account : user.Name),
        };
        var name = new Label
        {
            Text = string.IsNullOrWhiteSpace(user.Name) ? user.Account : user.Name,
            Font = Theme.TitleFont,
            ForeColor = Theme.Text,
            AutoSize = true,
            Location = new Point(92, 20),
            BackColor = Color.Transparent,
        };
        var account = new Label
        {
            Text = string.IsNullOrWhiteSpace(user.Account) ? "未设置账号" : user.Account,
            Font = Theme.BaseFont,
            ForeColor = Theme.Muted,
            AutoSize = true,
            Location = new Point(94, 54),
            BackColor = Color.Transparent,
        };
        var server = new Label
        {
            Text = "服务地址：" + api.BaseUrl,
            Font = Theme.SmallFont,
            ForeColor = Theme.Muted,
            AutoSize = false,
            Location = new Point(24, 96),
            Size = new Size(NominalCardWidth - 48, 22),
            Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right,
            AutoEllipsis = true,
            TextAlign = ContentAlignment.MiddleLeft,
            BackColor = Color.Transparent,
        };
        var sessionTip = new Label
        {
            Text = "登录状态长期保持：180 天内有使用自动续期；退出登录后需重新输入密码。",
            Font = Theme.SmallFont,
            ForeColor = Theme.Subtle,
            AutoSize = false,
            Location = new Point(24, 122),
            Size = new Size(NominalCardWidth - 48, 24),
            Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right,
            AutoEllipsis = true,
            TextAlign = ContentAlignment.MiddleLeft,
            BackColor = Color.Transparent,
        };
        accountCard.Controls.AddRange(new Control[] { avatar, name, account, server, sessionTip });

        // ---- 应用更新卡片 ----
        var updateCard = new CardPanel
        {
            Dock = DockStyle.Top,
            Height = 212,
            CornerRadius = 12,
            Padding = new Padding(0),
            Size = new Size(NominalCardWidth, 212),
        };
        var updateTitle = new Label
        {
            Text = "应用更新",
            Font = Theme.SectionFont,
            ForeColor = Theme.Text,
            AutoSize = true,
            Location = new Point(24, 18),
            BackColor = Color.Transparent,
        };
        var updateSubtitle = new Label
        {
            Text = $"检查新版本并下载 Windows 安装包（当前客户端版本 {AppInfo.Version}）",
            Font = Theme.SmallFont,
            ForeColor = Theme.Muted,
            AutoSize = false,
            Location = new Point(24, 44),
            Size = new Size(NominalCardWidth - 48, 20),
            Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right,
            AutoEllipsis = true,
            BackColor = Color.Transparent,
        };
        _checkUpdateButton = Theme.CreateButton("检查更新", ButtonKind.Secondary);
        _checkUpdateButton.AutoSize = false;
        _checkUpdateButton.Location = new Point(24, 76);
        _checkUpdateButton.Size = new Size(112, 36);
        _checkUpdateButton.Click += async (_, _) => await CheckUpdateAsync();

        _downloadButton = Theme.CreateButton("下载并安装更新", ButtonKind.Primary);
        _downloadButton.AutoSize = false;
        _downloadButton.Location = new Point(148, 76);
        _downloadButton.Size = new Size(156, 36);
        _downloadButton.Visible = false;
        _downloadButton.Click += async (_, _) => await DownloadUpdateAsync();

        _updateStatus = new Label
        {
            AutoSize = false,
            Location = new Point(24, 126),
            Size = new Size(NominalCardWidth - 48, 42),
            Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right,
            ForeColor = Theme.Muted,
            TextAlign = ContentAlignment.TopLeft,
            BackColor = Color.Transparent,
            Text = "点击「检查更新」查看是否有新版本。",
        };
        _downloadProgress = new ProgressBar
        {
            Location = new Point(24, 178),
            Size = new Size(NominalCardWidth - 48, 10),
            Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right,
            Minimum = 0,
            Maximum = 100,
            Visible = false,
        };
        updateCard.Controls.AddRange(new Control[]
        {
            updateTitle, updateSubtitle, _checkUpdateButton, _downloadButton, _updateStatus, _downloadProgress,
        });

        // ---- 关于卡片 ----
        var aboutCard = new CardPanel
        {
            Dock = DockStyle.Top,
            Height = 128,
            CornerRadius = 12,
            Padding = new Padding(0),
            Size = new Size(NominalCardWidth, 128),
        };
        var aboutTitle = new Label
        {
            Text = "关于",
            Font = Theme.SectionFont,
            ForeColor = Theme.Text,
            AutoSize = true,
            Location = new Point(24, 18),
            BackColor = Color.Transparent,
        };
        var aboutText = new Label
        {
            Text = "个人工作台 Windows 客户端 · 笔记、书籍、提醒与设置",
            Font = Theme.SmallFont,
            ForeColor = Theme.Muted,
            AutoSize = false,
            Location = new Point(24, 46),
            Size = new Size(NominalCardWidth - 48, 20),
            Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right,
            AutoEllipsis = true,
            BackColor = Color.Transparent,
        };
        var releaseButton = Theme.CreateButton("打开 GitHub Releases", ButtonKind.Secondary);
        releaseButton.AutoSize = false;
        releaseButton.Location = new Point(24, 74);
        releaseButton.Size = new Size(170, 36);
        releaseButton.Click += (_, _) =>
        {
            try { Process.Start(new ProcessStartInfo("https://github.com/jiangood/jt_workbench/releases") { UseShellExecute = true }); }
            catch { }
        };
        var logout = Theme.CreateButton("退出登录", ButtonKind.DangerGhost);
        logout.AutoSize = false;
        logout.Size = new Size(104, 36);
        logout.Location = new Point(NominalCardWidth - 24 - 104, 74);
        logout.Anchor = AnchorStyles.Top | AnchorStyles.Right;
        logout.BackColor = Theme.Surface;
        logout.FlatAppearance.BorderColor = Theme.Surface;
        logout.Click += (_, _) =>
        {
            if (MessageBox.Show(this, "确定退出登录？", "个人工作台", MessageBoxButtons.YesNo, MessageBoxIcon.Question) == DialogResult.Yes)
                onLogout();
        };
        aboutCard.Controls.AddRange(new Control[] { aboutTitle, aboutText, releaseButton, logout });

        Panel Gap() => new() { Dock = DockStyle.Top, Height = 12, BackColor = Theme.Background };
        root.Controls.Add(aboutCard);
        root.Controls.Add(Gap());
        root.Controls.Add(updateCard);
        root.Controls.Add(Gap());
        root.Controls.Add(accountCard);

        Controls.Add(root);
    }

    private static string InitialOf(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return "?";
        var trimmed = value!.Trim();
        return trimmed.Substring(0, 1).ToUpperInvariant();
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
        var previousText = _checkUpdateButton.Text;
        _checkUpdateButton.Text = "检查中…";
        _downloadButton.Visible = false;
        _downloadProgress.Visible = false;
        _updateStatus.ForeColor = Theme.Muted;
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
                _updateStatus.ForeColor = Theme.Primary;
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
            _updateStatus.ForeColor = Theme.Danger;
            _updateStatus.Text = ex.Message;
        }
        finally
        {
            _checkUpdateButton.Enabled = true;
            _checkUpdateButton.Text = previousText;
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
        _updateStatus.ForeColor = Theme.Muted;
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
            _updateStatus.ForeColor = Theme.Primary;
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
                _updateStatus.ForeColor = Theme.Danger;
                _updateStatus.Text = "启动安装程序失败：" + ex.Message;
            }
        }
        catch (Exception ex)
        {
            _downloadProgress.Visible = false;
            _updateStatus.ForeColor = Theme.Danger;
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

    private sealed class AvatarPanel : Control
    {
        public AvatarPanel()
        {
            SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer |
                     ControlStyles.ResizeRedraw | ControlStyles.SupportsTransparentBackColor, true);
            Font = new Font(Theme.UiFontFamily, 15f, FontStyle.Bold);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            var g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            var circle = new RectangleF(1f, 1f, Width - 2f, Height - 2f);
            using var brush = new SolidBrush(Theme.PrimarySoft);
            g.FillEllipse(brush, circle);
            TextRenderer.DrawText(g, Text, Font, Rectangle.Round(circle), Theme.Primary,
                TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.SingleLine);
        }
    }
}
