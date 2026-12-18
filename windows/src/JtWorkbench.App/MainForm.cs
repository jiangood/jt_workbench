using System;
using System.Drawing;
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
    private readonly Label _header;
    private readonly Button _navNotes;
    private readonly Button _navBooks;
    private readonly Button _navMusic;
    private readonly Button _navReminders;
    private readonly Button _navSettings;
    private UserControl? _currentPage;

    public bool LogoutRequested { get; private set; }

    public MainForm(JtApiClient api, SessionStore store, UserInfo user)
    {
        _api = api;
        _store = store;
        _user = user;
        Theme.ApplyForm(this);
        Text = "个人工作台";
        StartPosition = FormStartPosition.CenterScreen;
        Width = 1180;
        Height = 780;
        MinimumSize = new Size(960, 640);

        var sidebar = new Panel
        {
            Dock = DockStyle.Left,
            Width = 190,
            BackColor = Theme.PrimaryDark,
            Padding = new Padding(14, 24, 14, 16),
        };
        var brand = new Label
        {
            Text = "个人工作台",
            ForeColor = Color.White,
            Font = new Font("Microsoft YaHei UI", 15f, FontStyle.Bold),
            AutoSize = true,
            Location = new Point(18, 22),
        };
        _navNotes = CreateNavButton("笔记", 82);
        _navBooks = CreateNavButton("书籍", 128);
        _navMusic = CreateNavButton("音乐", 174);
        _navReminders = CreateNavButton("提醒", 220);
        _navSettings = CreateNavButton("设置", 266);
        _navNotes.Click += (_, _) => ShowPage(new NotesPage(_api, HandleUnauthorized));
        _navBooks.Click += (_, _) => ShowPage(new BooksPage(_api, HandleUnauthorized));
        _navMusic.Click += (_, _) => ShowPage(new MusicPage(_api, HandleUnauthorized));
        _navReminders.Click += (_, _) => ShowPage(new RemindersPage(_api, HandleUnauthorized));
        _navSettings.Click += (_, _) => ShowPage(new SettingsPage(_api, _user, DoLogout));

        var userName = new Label
        {
            Text = string.IsNullOrWhiteSpace(_user.Name) ? _user.Account : _user.Name,
            ForeColor = Color.FromArgb(0xD5, 0xE8, 0xDB),
            AutoSize = false,
            Location = new Point(18, 600),
            Size = new Size(156, 24),
            Anchor = AnchorStyles.Left | AnchorStyles.Bottom,
            TextAlign = ContentAlignment.MiddleLeft,
        };
        var logoutButton = Theme.CreateButton("退出登录");
        logoutButton.Location = new Point(16, 634);
        logoutButton.Size = new Size(158, 34);
        logoutButton.Anchor = AnchorStyles.Left | AnchorStyles.Bottom;
        logoutButton.Click += (_, _) => DoLogout();

        sidebar.Controls.AddRange(new Control[]
        {
            brand, _navNotes, _navBooks, _navMusic, _navReminders, _navSettings, userName, logoutButton,
        });

        _header = new Label
        {
            Dock = DockStyle.Top,
            Height = 58,
            BackColor = Theme.Background,
            ForeColor = Theme.Text,
            Font = Theme.TitleFont,
            TextAlign = ContentAlignment.MiddleLeft,
            Padding = new Padding(22, 0, 0, 0),
            Text = "笔记",
        };

        var contentHost = new Panel
        {
            Dock = DockStyle.Fill,
            BackColor = Theme.Background,
            Padding = new Padding(16, 0, 16, 14),
        };
        _content = new Panel { Dock = DockStyle.Fill, BackColor = Theme.Background };
        contentHost.Controls.Add(_content);

        Controls.Add(contentHost);
        Controls.Add(_header);
        Controls.Add(sidebar);

        Shown += (_, _) => ShowPage(new NotesPage(_api, HandleUnauthorized));
    }

    private Button CreateNavButton(string text, int top)
    {
        var button = new Button
        {
            Text = text,
            Location = new Point(14, top),
            Size = new Size(162, 38),
            FlatStyle = FlatStyle.Flat,
            BackColor = Theme.PrimaryDark,
            ForeColor = Color.White,
            Font = new Font("Microsoft YaHei UI", 10.5f),
            TextAlign = ContentAlignment.MiddleLeft,
            Padding = new Padding(14, 0, 0, 0),
            Cursor = Cursors.Hand,
        };
        button.FlatAppearance.BorderSize = 0;
        button.FlatAppearance.MouseOverBackColor = Theme.Primary;
        return button;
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
        _header.Text = page is NotesPage ? "笔记"
            : page is BooksPage ? "书籍"
            : page is MusicPage ? "音乐"
            : page is RemindersPage ? "提醒"
            : page is SettingsPage ? "设置"
            : "";
        HighlightNav(page);
    }

    internal UserControl? CurrentPageForSmoke => _currentPage;

    internal void NavigateForSmoke(string page)
    {
        if (page == "notes") _navNotes.PerformClick();
        else if (page == "books") _navBooks.PerformClick();
        else if (page == "music") _navMusic.PerformClick();
        else if (page == "reminders") _navReminders.PerformClick();
        else if (page == "settings") _navSettings.PerformClick();
    }

    private void HighlightNav(UserControl page)
    {
        foreach (var (button, active) in new[]
                 {
                     (_navNotes, page is NotesPage),
                     (_navBooks, page is BooksPage),
                     (_navMusic, page is MusicPage),
                     (_navReminders, page is RemindersPage),
                     (_navSettings, page is SettingsPage),
                 })
        {
            button.BackColor = active ? Theme.Primary : Theme.PrimaryDark;
        }
    }

    private void HandleUnauthorized()
    {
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
        try { Task.Run(() => _api.LogoutAsync()).Wait(TimeSpan.FromSeconds(3)); } catch { }
        apiClear();
        LogoutRequested = true;
        Close();
    }
}
