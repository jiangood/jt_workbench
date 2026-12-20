using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Threading.Tasks;
using System.Windows.Forms;
using JtWorkbench.Core;

namespace JtWorkbench.App;

internal sealed class MainForm : Form
{
    private readonly JtApiClient _api;
    private readonly SessionStore _store;
    private readonly UserInfo _user;
    private readonly Panel _content;
    private readonly Label _headerTitle;
    private readonly Label _headerSubtitle;
    private readonly NavItem _navNotes;
    private readonly NavItem _navBooks;
    private readonly NavItem _navMusic;
    private readonly NavItem _navNetdisk;
    private readonly NavItem _navReminders;
    private readonly NavItem _navSettings;
    private readonly MusicPlayback _playback;
    private readonly NetdiskMountManager _mounts;
    private readonly MusicMiniPlayerBar _miniPlayer;
    private UserControl? _currentPage;

    public bool LogoutRequested { get; private set; }

    public MainForm(JtApiClient api, SessionStore store, UserInfo user)
    {
        _api = api;
        _store = store;
        _user = user;
        _playback = new MusicPlayback(this, _api, MusicCacheStore.CreateDefault());
        _mounts = new NetdiskMountManager(_api);
        _miniPlayer = new MusicMiniPlayerBar(_playback) { Dock = DockStyle.Bottom, Visible = false };
        _playback.StateChanged += HandlePlaybackStateChanged;
        _playback.PlaybackEnded += HandlePlaybackEnded;
        Theme.ApplyForm(this);
        Text = "个人工作台";
        StartPosition = FormStartPosition.CenterScreen;
        Width = 1200;
        Height = 800;
        MinimumSize = new Size(980, 660);
        DoubleBuffered = true;

        // ---- 侧栏 ----
        var sidebar = new Panel
        {
            Dock = DockStyle.Left,
            Width = 212,
            BackColor = Theme.PrimaryDark,
        };

        var brandPanel = new Panel
        {
            Dock = DockStyle.Top,
            Height = 92,
            BackColor = Theme.PrimaryDark,
        };
        var brand = new Label
        {
            Text = "个人工作台",
            ForeColor = Color.White,
            Font = Theme.BrandFont,
            AutoSize = true,
            Location = new Point(22, 24),
            BackColor = Color.Transparent,
        };
        var brandSub = new Label
        {
            Text = "记录 · 阅读 · 提醒",
            ForeColor = Color.FromArgb(0x9F, 0xC6, 0xAD),
            Font = Theme.SmallFont,
            AutoSize = true,
            Location = new Point(24, 56),
            BackColor = Color.Transparent,
        };
        brandPanel.Controls.AddRange(new Control[] { brand, brandSub });

        _navNotes = new NavItem("笔记", Icons.Note);
        _navBooks = new NavItem("书籍", Icons.Library);
        _navMusic = new NavItem("音乐", Icons.Music);
        _navNetdisk = new NavItem("网盘", Icons.Cloud);
        _navReminders = new NavItem("提醒", Icons.Reminder);
        _navSettings = new NavItem("设置", Icons.Settings);
        _navNotes.Click += (_, _) => ShowPage(new NotesPage(_api, HandleUnauthorized));
        _navBooks.Click += (_, _) => ShowPage(new BooksPage(_api, HandleUnauthorized));
        _navMusic.Click += (_, _) => ShowPage(new MusicPage(_api, HandleUnauthorized, _playback, canEdit: _user.HasPermission("music:edit")));
        _navNetdisk.Click += (_, _) => ShowPage(new NetdiskPage(_api, HandleUnauthorized, _mounts, canEdit: _user.HasPermission("netdisk:edit")));
        _miniPlayer.OpenMusicRequested += (_, _) => _navMusic.PerformClick();
        _navReminders.Click += (_, _) => ShowPage(new RemindersPage(_api, HandleUnauthorized));
        _navSettings.Click += (_, _) => ShowPage(new SettingsPage(_api, _user, DoLogout));

        var navPanel = new TableLayoutPanel
        {
            Dock = DockStyle.Top,
            AutoSize = true,
            AutoSizeMode = AutoSizeMode.GrowAndShrink,
            ColumnCount = 1,
            RowCount = 6,
            Margin = Padding.Empty,
            Padding = new Padding(0, 2, 0, 0),
            BackColor = Theme.PrimaryDark,
        };
        navPanel.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f));
        var navItems = new[] { _navNotes, _navBooks, _navMusic, _navNetdisk, _navReminders, _navSettings };
        for (var i = 0; i < navItems.Length; i++)
        {
            navPanel.RowStyles.Add(new RowStyle(SizeType.Absolute, 46f));
            var item = navItems[i];
            item.Dock = DockStyle.Fill;
            item.Margin = Padding.Empty;
            navPanel.Controls.Add(item, 0, i);
        }

        var footer = new Panel
        {
            Dock = DockStyle.Bottom,
            Height = 132,
            BackColor = Theme.PrimaryDark,
        };
        var avatar = new AvatarBadge
        {
            Location = new Point(20, 16),
            Size = new Size(38, 38),
            Text = InitialOf(string.IsNullOrWhiteSpace(_user.Name) ? _user.Account : _user.Name),
        };
        var userName = new Label
        {
            Text = string.IsNullOrWhiteSpace(_user.Name) ? _user.Account : _user.Name,
            ForeColor = Color.White,
            Font = Theme.BaseBoldFont,
            AutoSize = false,
            Location = new Point(68, 12),
            Size = new Size(132, 22),
            TextAlign = ContentAlignment.MiddleLeft,
            AutoEllipsis = true,
            BackColor = Color.Transparent,
        };
        var userAccount = new Label
        {
            Text = string.IsNullOrWhiteSpace(_user.Account) ? "" : _user.Account,
            ForeColor = Color.FromArgb(0x9F, 0xC6, 0xAD),
            Font = Theme.SmallFont,
            AutoSize = false,
            Location = new Point(68, 34),
            Size = new Size(132, 18),
            TextAlign = ContentAlignment.MiddleLeft,
            AutoEllipsis = true,
            BackColor = Color.Transparent,
        };
        var logoutButton = Theme.CreateButton("退出登录", ButtonKind.SidebarGhost);
        logoutButton.AutoSize = false;
        logoutButton.Location = new Point(12, 76);
        logoutButton.Size = new Size(188, 36);
        logoutButton.TextAlign = ContentAlignment.MiddleLeft;
        logoutButton.Padding = new Padding(14, 0, 0, 0);
        logoutButton.Anchor = AnchorStyles.Left | AnchorStyles.Bottom;
        logoutButton.Click += (_, _) => DoLogout();
        footer.Controls.AddRange(new Control[] { avatar, userName, userAccount, logoutButton });

        sidebar.Controls.Add(footer);
        sidebar.Controls.Add(navPanel);
        sidebar.Controls.Add(brandPanel);

        // ---- 头部 ----
        var header = new Panel
        {
            Dock = DockStyle.Top,
            Height = 76,
            BackColor = Theme.Background,
        };
        header.Paint += (_, e) =>
        {
            using var pen = new Pen(Theme.Border, 1f);
            e.Graphics.DrawLine(pen, 0, header.Height - 1, header.Width, header.Height - 1);
        };
        _headerTitle = new Label
        {
            ForeColor = Theme.Text,
            Font = Theme.PageTitleFont,
            AutoSize = true,
            Location = new Point(22, 14),
            BackColor = Color.Transparent,
            Text = "笔记",
        };
        _headerSubtitle = new Label
        {
            ForeColor = Theme.Muted,
            Font = Theme.SmallFont,
            AutoSize = true,
            Location = new Point(24, 46),
            BackColor = Color.Transparent,
            Text = "记录想法，整理知识",
        };
        header.Controls.AddRange(new Control[] { _headerTitle, _headerSubtitle });

        var contentHost = new Panel
        {
            Dock = DockStyle.Fill,
            BackColor = Theme.Background,
            Padding = new Padding(20, 14, 20, 14),
        };
        _content = new Panel { Dock = DockStyle.Fill, BackColor = Theme.Background };
        contentHost.Controls.Add(_content);
        contentHost.Controls.Add(_miniPlayer);

        Controls.Add(contentHost);
        Controls.Add(header);
        Controls.Add(sidebar);

        Shown += (_, _) => ShowPage(new NotesPage(_api, HandleUnauthorized));
    }

    private static string InitialOf(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return "?";
        var trimmed = value!.Trim();
        return trimmed.Substring(0, 1).ToUpperInvariant();
    }

    private void ShowPage(UserControl page)
    {
        _content.SuspendLayout();
        _content.Controls.Clear();
        _currentPage?.Dispose();
        _currentPage = page;
        page.Dock = DockStyle.Fill;
        _content.Controls.Add(page);
        _content.ResumeLayout();
        if (page is NotesPage)
        {
            _headerTitle.Text = "笔记";
            _headerSubtitle.Text = "记录想法，整理知识";
        }
        else if (page is BooksPage)
        {
            _headerTitle.Text = "书籍";
            _headerSubtitle.Text = "书架与离线阅读";
        }
        else if (page is MusicPage)
        {
            _headerTitle.Text = "音乐";
            _headerSubtitle.Text = "在线流媒体播放";
        }
        else if (page is NetdiskPage)
        {
            _headerTitle.Text = "网盘";
            _headerSubtitle.Text = "百度网盘文件管理与本地盘符挂载";
        }
        else if (page is RemindersPage)
        {
            _headerTitle.Text = "提醒";
            _headerSubtitle.Text = "重要日期与重复提醒";
        }
        else if (page is SettingsPage)
        {
            _headerTitle.Text = "设置";
            _headerSubtitle.Text = "账号、版本与更新";
        }
        else
        {
            _headerTitle.Text = "";
            _headerSubtitle.Text = "";
        }
        HighlightNav(page);
        UpdateMiniPlayerVisibility();
    }

    private void HandlePlaybackStateChanged()
    {
        if (IsDisposed) return;
        UpdateMiniPlayerVisibility();
    }

    private void HandlePlaybackEnded(string? title, Exception? error)
    {
        if (IsDisposed) return;
        UpdateMiniPlayerVisibility();
        if (error != null)
        {
            MessageBox.Show(this, "播放失败：" + error.Message, "个人工作台", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }
    }

    private void UpdateMiniPlayerVisibility()
    {
        if (IsDisposed) return;
        var show = _playback.Current != null && !(_currentPage is MusicPage);
        if (_miniPlayer.Visible != show) _miniPlayer.Visible = show;
        if (show) _miniPlayer.RefreshState();
    }

    internal UserControl? CurrentPageForSmoke => _currentPage;

    internal void NavigateForSmoke(string page)
    {
        if (page == "notes") _navNotes.PerformClick();
        else if (page == "books") _navBooks.PerformClick();
        else if (page == "music") _navMusic.PerformClick();
        else if (page == "netdisk") _navNetdisk.PerformClick();
        else if (page == "reminders") _navReminders.PerformClick();
        else if (page == "settings") _navSettings.PerformClick();
    }

    protected override bool ProcessCmdKey(ref Message msg, Keys keyData)
    {
        if (keyData == (Keys.Control | Keys.D1)) { _navNotes.PerformClick(); return true; }
        if (keyData == (Keys.Control | Keys.D2)) { _navBooks.PerformClick(); return true; }
        if (keyData == (Keys.Control | Keys.D3)) { _navMusic.PerformClick(); return true; }
        if (keyData == (Keys.Control | Keys.D4)) { _navReminders.PerformClick(); return true; }
        if (keyData == (Keys.Control | Keys.D5)) { _navSettings.PerformClick(); return true; }
        if (keyData == (Keys.Control | Keys.D6)) { _navNetdisk.PerformClick(); return true; }
        return base.ProcessCmdKey(ref msg, keyData);
    }

    private void HighlightNav(UserControl page)
    {
        _navNotes.Active = page is NotesPage;
        _navBooks.Active = page is BooksPage;
        _navMusic.Active = page is MusicPage;
        _navNetdisk.Active = page is NetdiskPage;
        _navReminders.Active = page is RemindersPage;
        _navSettings.Active = page is SettingsPage;
    }

    private void HandleUnauthorized()
    {
        try { _mounts.UnmountAll(); } catch { }
        apiClear();
        if (IsDisposed) return;
        MessageBox.Show(this, "登录已过期，请重新登录。", "个人工作台", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        LogoutRequested = true;
        Close();
    }

    private void apiClear()
    {
        _api.SessionToken = null;
        _store.Clear();
    }

    private void DoLogout()
    {
        if (MessageBox.Show(this, "确定退出登录？", "个人工作台", MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes)
            return;
        try { _mounts.UnmountAll(); } catch { }
        try { Task.Run(() => _api.LogoutAsync()).Wait(TimeSpan.FromSeconds(3)); } catch { }
        _playback.Stop();
        apiClear();
        LogoutRequested = true;
        Close();
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            try { _mounts.Dispose(); } catch { }
            _playback.StateChanged -= HandlePlaybackStateChanged;
            _playback.PlaybackEnded -= HandlePlaybackEnded;
            _playback.Dispose();
        }
        base.Dispose(disposing);
    }

    private sealed class AvatarBadge : Control
    {
        public AvatarBadge()
        {
            SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer |
                     ControlStyles.ResizeRedraw | ControlStyles.SupportsTransparentBackColor, true);
            BackColor = Color.Transparent;
            Font = new Font(Theme.UiFontFamily, 11f, FontStyle.Bold);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            var g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            using (var bg = new SolidBrush(Theme.PrimaryDark)) g.FillRectangle(bg, ClientRectangle);
            var circle = new RectangleF(0.5f, 0.5f, Width - 1f, Height - 1f);
            using var brush = new SolidBrush(Color.FromArgb(0x3A, 0x7F, 0x5F));
            g.FillEllipse(brush, circle);
            TextRenderer.DrawText(g, Text, Font, Rectangle.Round(circle), Color.White,
                TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.SingleLine);
        }
    }
}
