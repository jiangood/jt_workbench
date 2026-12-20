using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Threading.Tasks;
using System.Windows.Forms;
using JtWorkbench.Core;

namespace JtWorkbench.App;

internal sealed class MusicPage : UserControl
{
    private readonly JtApiClient _api;
    private readonly Action _onUnauthorized;
    private readonly MusicPlayback _playback;
    private readonly MusicCacheStore _cache;
    private readonly bool _canEdit;
    private MusicPlayer _player => _playback.Player;
    private readonly SearchBox _search;
    private readonly Button _refreshButton;
    private readonly Button _autoLyricButton;
    private readonly Button _autoMetadataButton;
    private readonly Button _playButton;
    private readonly Button _deleteCacheButton;
    private readonly ThemedListView _list;
    private readonly StateOverlay _overlay;
    private readonly CardPanel _playerPanel;
    private readonly Label _nowPlaying;
    private readonly Label _nowSubtitle;
    private readonly Label _lyricLine;
    private readonly Label _position;
    private readonly Label _duration;
    private readonly TrackBar _seekBar;
    private readonly Button _prevButton;
    private readonly Button _playToggleButton;
    private readonly Button _nextButton;
    private readonly Label _status;
    private readonly Label _hint;
    private readonly ContextMenuStrip _menu;
    private readonly ToolStripMenuItem _menuPlay;
    private readonly ToolStripMenuItem _menuAutoLyric;
    private readonly ToolStripMenuItem _menuAutoMetadata;
    private readonly ToolStripMenuItem _menuDeleteCache;
    private readonly System.Windows.Forms.Timer _timer;
    private readonly System.Windows.Forms.Timer _searchDebounce;
    private readonly System.Windows.Forms.Timer _statusTimer;
    private List<MusicItem> _tracks = new();
    private MusicItem? _currentMusic;
    private bool _autoRunning;
    private bool _seeking;
    private bool _loading;
    private bool _reloadRequested;
    private string _defaultStatus = "";
    private List<LrcLine> _lyricLines = new();
    private string? _lyricMusicId;

    public MusicPage(JtApiClient api, Action onUnauthorized, MusicPlayback playback, bool canEdit = true)
    {
        _api = api;
        _onUnauthorized = onUnauthorized;
        _playback = playback;
        _cache = playback.Cache;
        _canEdit = canEdit;
        BackColor = Theme.Background;

        // ---- 顶部操作栏 ----
        var topBar = new Panel { Dock = DockStyle.Top, Height = 44, BackColor = Theme.Background };
        _search = new SearchBox("搜索歌名、歌手或专辑")
        {
            Location = new Point(0, 2),
            Size = new Size(300, 36),
            Anchor = AnchorStyles.Top | AnchorStyles.Left,
        };
        _searchDebounce = new System.Windows.Forms.Timer { Interval = 300 };
        _searchDebounce.Tick += async (_, _) =>
        {
            _searchDebounce.Stop();
            await LoadAsync();
        };
        _search.SearchRequested += async (_, _) =>
        {
            _searchDebounce.Stop();
            await LoadAsync();
        };
        _search.InputTextChanged += (_, _) =>
        {
            _searchDebounce.Stop();
            _searchDebounce.Start();
        };

        _refreshButton = Theme.CreateIconButton(Icons.Refresh, "刷新", "刷新（F5）");
        _refreshButton.Size = new Size(36, 36);
        _refreshButton.Click += async (_, _) => await LoadAsync();
        _autoLyricButton = Theme.CreateButton("自动歌词", ButtonKind.Secondary);
        _autoLyricButton.AutoSize = false;
        _autoLyricButton.Size = new Size(98, 36);
        _autoLyricButton.Visible = _canEdit;
        _autoLyricButton.Click += async (_, _) => await AutoLyricsAsync(null);
        _autoMetadataButton = Theme.CreateButton("自动元数据", ButtonKind.Secondary);
        _autoMetadataButton.AutoSize = false;
        _autoMetadataButton.Size = new Size(120, 36);
        _autoMetadataButton.Visible = _canEdit;
        _autoMetadataButton.Click += async (_, _) => await AutoMetadataAsync(null);
        topBar.Controls.AddRange(new Control[]
        {
            _search, _refreshButton, _autoLyricButton, _autoMetadataButton,
        });
        topBar.Resize += (_, _) => LayoutTopBar(topBar);
        topBar.Layout += (_, _) => LayoutTopBar(topBar);

        // ---- 选中项操作栏 ----
        var actionBar = new Panel { Dock = DockStyle.Top, Height = 46, BackColor = Theme.Background };
        _playButton = Theme.CreateButton("播放", ButtonKind.Secondary);
        _playButton.AutoSize = false;
        _playButton.Size = new Size(92, 34);
        _playButton.Location = new Point(0, 5);
        _playButton.Click += async (_, _) => await TogglePlaySelectedAsync();
        _deleteCacheButton = Theme.CreateButton("删除本地缓存", ButtonKind.DangerGhost);
        _deleteCacheButton.AutoSize = false;
        _deleteCacheButton.Size = new Size(122, 34);
        _deleteCacheButton.Location = new Point(100, 5);
        _deleteCacheButton.Click += (_, _) => DeleteLocalCache();
        actionBar.Controls.AddRange(new Control[] { _playButton, _deleteCacheButton });

        // ---- 右键菜单 ----
        _menu = Theme.CreateContextMenu();
        _menuPlay = Theme.CreateMenuItem("播放", Icons.Play, async (_, _) => await TogglePlaySelectedAsync());
        _menuAutoLyric = Theme.CreateMenuItem("自动搜索歌词", Icons.Music, async (_, _) => await AutoLyricsAsync(SelectedMusic));
        _menuAutoLyric.Visible = _canEdit;
        _menuAutoMetadata = Theme.CreateMenuItem("自动编辑元数据", Icons.Music, async (_, _) => await AutoMetadataAsync(SelectedMusic));
        _menuAutoMetadata.Visible = _canEdit;
        _menuDeleteCache = Theme.CreateMenuItem("删除本地缓存", Icons.Delete, (_, _) => DeleteLocalCache());
        _menuDeleteCache.ForeColor = Theme.Danger;
        _menu.Items.AddRange(new ToolStripItem[]
        {
            _menuPlay, _menuAutoLyric, _menuAutoMetadata, new ToolStripSeparator(), _menuDeleteCache,
        });
        _menu.Opening += (_, e) =>
        {
            UpdateActionButtons();
            if (SelectedMusic == null) e.Cancel = true;
        };

        // ---- 列表卡片 ----
        var card = new CardPanel { Dock = DockStyle.Fill, Padding = new Padding(8), CornerRadius = 12 };
        _list = new ThemedListView
        {
            Dock = DockStyle.Fill,
            RowHeight = 78,
            ContextMenuStrip = _menu,
            AccessibleName = "音乐列表",
        };
        _list.PaintRow += PaintMusicRow;
        _list.DoubleClick += async (_, _) => await TogglePlaySelectedAsync();
        _list.SelectedIndexChanged += (_, _) => UpdateActionButtons();
        _list.MouseDown += (_, e) =>
        {
            if (e.Button != MouseButtons.Right) return;
            var hit = _list.HitTest(e.X, e.Y);
            if (hit.Item != null) hit.Item.Selected = true;
        };
        _overlay = new StateOverlay();
        _overlay.ActionClicked += async (_, _) =>
        {
            if (string.IsNullOrWhiteSpace(_search.Text)) return;
            _searchDebounce.Stop();
            _search.Text = "";
            _searchDebounce.Stop();
            await LoadAsync();
        };
        card.Controls.Add(_list);
        card.Controls.Add(_overlay);

        // ---- 底部播放器 ----
        _playerPanel = new CardPanel
        {
            Dock = DockStyle.Bottom,
            Height = 116,
            CornerRadius = 12,
            Padding = new Padding(0),
        };
        _nowPlaying = new Label
        {
            Text = "未在播放",
            ForeColor = Theme.Text,
            Font = new Font(Theme.UiFontFamily, 10.5f, FontStyle.Bold),
            AutoSize = false,
            BackColor = Color.Transparent,
            AutoEllipsis = true,
            TextAlign = ContentAlignment.MiddleLeft,
        };
        _nowSubtitle = new Label
        {
            Text = "选择曲目即可在线播放，支持歌词与元数据管理",
            ForeColor = Theme.Muted,
            Font = Theme.SmallFont,
            AutoSize = false,
            BackColor = Color.Transparent,
            AutoEllipsis = true,
            TextAlign = ContentAlignment.MiddleLeft,
        };
        _lyricLine = new Label
        {
            Text = "",
            ForeColor = Theme.Primary,
            Font = Theme.SmallFont,
            AutoSize = false,
            BackColor = Color.Transparent,
            AutoEllipsis = true,
            TextAlign = ContentAlignment.MiddleLeft,
            Cursor = Cursors.Hand,
        };
        _lyricLine.Click += (_, _) => ShowLyricsWindow();
        _position = new Label
        {
            Text = "0:00",
            ForeColor = Theme.Muted,
            Font = Theme.SmallFont,
            AutoSize = false,
            BackColor = Color.Transparent,
            TextAlign = ContentAlignment.MiddleLeft,
        };
        _duration = new Label
        {
            Text = "0:00",
            ForeColor = Theme.Muted,
            Font = Theme.SmallFont,
            AutoSize = false,
            BackColor = Color.Transparent,
            TextAlign = ContentAlignment.MiddleRight,
        };
        _seekBar = new TrackBar
        {
            Minimum = 0,
            Maximum = 1000,
            TickStyle = TickStyle.None,
            AutoSize = false,
            BackColor = Theme.Surface,
        };
        _seekBar.MouseDown += (_, _) => _seeking = true;
        _seekBar.MouseUp += (_, _) =>
        {
            _seeking = false;
            if (_currentMusic == null) return;
            var total = _player.Duration.TotalMilliseconds;
            if (total > 0) _player.Position = TimeSpan.FromMilliseconds(_seekBar.Value / 1000.0 * total);
        };
        _prevButton = Theme.CreateIconButton(Icons.Previous, "上一首", "上一首", ButtonKind.Secondary);
        _prevButton.Size = new Size(38, 36);
        _prevButton.Click += async (_, _) => await PlayRelativeAsync(-1);
        _playToggleButton = Theme.CreateIconButton(Icons.Play, "播放或暂停", "播放 / 暂停", ButtonKind.Primary);
        _playToggleButton.Size = new Size(46, 36);
        _playToggleButton.Click += async (_, _) => await TogglePlaySelectedAsync();
        _nextButton = Theme.CreateIconButton(Icons.Next, "下一首", "下一首", ButtonKind.Secondary);
        _nextButton.Size = new Size(38, 36);
        _nextButton.Click += async (_, _) => await PlayRelativeAsync(1);
        _playerPanel.Controls.AddRange(new Control[]
        {
            _nowPlaying, _nowSubtitle, _lyricLine, _seekBar, _position, _duration, _prevButton, _playToggleButton, _nextButton,
        });
        _playerPanel.Resize += (_, _) => LayoutPlayerPanel();

        // ---- 底部状态栏 ----
        var statusBar = new Panel { Dock = DockStyle.Bottom, Height = 30, BackColor = Theme.Background };
        _status = new Label
        {
            Dock = DockStyle.Fill,
            ForeColor = Theme.Muted,
            TextAlign = ContentAlignment.MiddleLeft,
            Padding = new Padding(4, 0, 0, 0),
            AutoEllipsis = true,
            BackColor = Color.Transparent,
        };
        _hint = new Label
        {
            Dock = DockStyle.Right,
            Width = 292,
            ForeColor = Theme.Subtle,
            Font = Theme.SmallFont,
            TextAlign = ContentAlignment.MiddleRight,
            Text = "Enter 播放 · F5 刷新 · 右键更多操作",
            BackColor = Color.Transparent,
        };
        statusBar.Controls.Add(_status);
        statusBar.Controls.Add(_hint);
        _statusTimer = new System.Windows.Forms.Timer { Interval = 3600 };
        _statusTimer.Tick += (_, _) =>
        {
            _statusTimer.Stop();
            if (IsDisposed) return;
            _status.ForeColor = Theme.Muted;
            _status.Text = _defaultStatus;
        };

        _timer = new System.Windows.Forms.Timer { Interval = 500 };
        _timer.Tick += (_, _) => UpdatePlayerView();
        _playback.PlaybackEnded += OnPlaybackEnded;

        Controls.Add(card);
        Controls.Add(statusBar);
        Controls.Add(_playerPanel);
        Controls.Add(actionBar);
        Controls.Add(topBar);
        Load += async (_, _) => await LoadAsync();
        LayoutPlayerPanel();
    }

    internal int ItemCountForSmoke => _tracks.Count;
    internal bool HasDownloadedForSmoke(string musicId) => _cache.IsCached(musicId);

    private MusicItem? SelectedMusic =>
        _list.SelectedItems.Count > 0 ? _list.SelectedItems[0].Tag as MusicItem : null;

    private void LayoutTopBar(Panel topBar)
    {
        const int y = 4;
        const int icon = 36;
        const int autoLyricW = 98;
        const int autoMetaW = 120;
        var right = topBar.Width;
        var autoMetaX = right - autoMetaW;
        var autoLyricX = autoMetaX - 8 - autoLyricW;
        var refreshX = autoLyricX - 8 - icon;
        _autoMetadataButton.SetBounds(autoMetaX, y, autoMetaW, icon);
        _autoLyricButton.SetBounds(autoLyricX, y, autoLyricW, icon);
        _refreshButton.SetBounds(refreshX, y, icon, icon);
        _search.SetBounds(0, y, Math.Min(300, Math.Max(140, refreshX - 16)), icon);
    }

    private void LayoutPlayerPanel()
    {
        var w = _playerPanel.ClientSize.Width;
        var h = _playerPanel.ClientSize.Height;
        if (w <= 0 || h <= 0) return;
        var buttonsW = 38 + 4 + 46 + 4 + 38;
        var titleW = Math.Max(100, w - 20 - 16 - buttonsW - 16);
        _nowPlaying.SetBounds(18, 6, titleW, 22);
        _nowSubtitle.SetBounds(18, 27, titleW, 18);
        _lyricLine.SetBounds(18, 47, Math.Max(100, w - 36), 20);
        var nextX = w - 18 - 38;
        var playX = nextX - 4 - 46;
        var prevX = playX - 4 - 38;
        _prevButton.SetBounds(prevX, 10, 38, 36);
        _playToggleButton.SetBounds(playX, 10, 46, 36);
        _nextButton.SetBounds(nextX, 10, 38, 36);
        const int timeW = 40;
        var seekY = h - 32;
        _position.SetBounds(18, seekY + 4, timeW, 22);
        _duration.SetBounds(w - 18 - timeW, seekY + 4, timeW, 22);
        _seekBar.SetBounds(18 + timeW + 8, seekY, Math.Max(60, w - 36 - timeW * 2 - 16), 28);
    }

    private void PaintMusicRow(RowPaintEventArgs e)
    {
        if (e.Item.Tag is not MusicItem music) return;
        var g = e.Graphics;
        var b = e.Bounds;
        var left = b.X + 14;
        var right = b.Right - 14;
        var isCurrent = _currentMusic?.Id == music.Id;

        var avatar = new Rectangle(left, b.Y + (b.Height - 44) / 2, 44, 44);
        Theme.FillRounded(g, avatar, 11f, isCurrent ? Theme.Primary : Theme.PrimarySoft);
        var glyph = isCurrent && _player.IsPlaying ? Icons.Pause : Icons.Music;
        using (var glyphFont = new Font("Segoe MDL2 Assets", 11f))
        {
            TextRenderer.DrawText(g, glyph, glyphFont, avatar, isCurrent ? Color.White : Theme.Primary,
                TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.SingleLine);
        }

        var textLeft = avatar.Right + 12;
        var cached = _cache.GetCached(music.Id);
        string badgeText;
        Color badgeBack;
        Color badgeColor;
        if (cached == null)
        {
            badgeText = "在线";
            badgeBack = Theme.InfoSoft;
            badgeColor = Theme.Primary;
        }
        else
        {
            badgeText = "已缓存";
            badgeBack = Theme.PrimarySoft;
            badgeColor = Theme.Primary;
        }
        var badgeW = Math.Max(56, TextRenderer.MeasureText(badgeText, Theme.SmallFont).Width + 20);
        var badgeRect = new Rectangle(right - badgeW, b.Y + 12, badgeW, 22);
        Theme.FillRounded(g, badgeRect, 11f, badgeBack);
        TextRenderer.DrawText(g, badgeText, Theme.SmallFont, badgeRect, badgeColor,
            TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.SingleLine);

        var textRight = badgeRect.X - 10;
        var textWidth = Math.Max(40, textRight - textLeft);
        var titleRect = new Rectangle(textLeft, b.Y + 8, textWidth, 24);
        TextRenderer.DrawText(g, string.IsNullOrWhiteSpace(music.Title) ? "无标题音乐" : music.Title,
            Theme.SectionFont, titleRect, isCurrent ? Theme.Primary : Theme.Text,
            TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.SingleLine);

        var subtitle = string.Join(" · ", new[] { music.Artist, music.Album }
            .Where(part => !string.IsNullOrWhiteSpace(part))
            .Select(part => part!.Trim()));
        if (string.IsNullOrWhiteSpace(subtitle)) subtitle = "未知歌手";
        var subtitleRect = new Rectangle(textLeft, b.Y + 32, textWidth, 18);
        TextRenderer.DrawText(g, subtitle, Theme.SmallFont, subtitleRect, Theme.Muted,
            TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.SingleLine);

        var meta = new List<string> { FormatDuration(music.Duration) };
        if (!string.IsNullOrWhiteSpace(music.Format)) meta.Add(music.Format!.ToUpperInvariant());
        if (music.Size is { } size && size > 0) meta.Add(BookCacheStore.FormatSize(size));
        if (music.HasLrc) meta.Add("歌词");
        if (cached != null) meta.Add($"本地 {BookCacheStore.FormatSize(cached.Size)}");
        var metaRect = new Rectangle(textLeft, b.Y + 51, textWidth, 18);
        TextRenderer.DrawText(g, string.Join(" · ", meta), Theme.SmallFont, metaRect, Theme.Subtle,
            TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.SingleLine);
    }

    private async Task LoadAsync()
    {
        if (_loading)
        {
            _reloadRequested = true;
            return;
        }
        _loading = true;
        if (_tracks.Count == 0)
        {
            _overlay.ShowLoading("正在加载音乐…");
            _status.ForeColor = Theme.Muted;
            _status.Text = "加载中…";
        }
        else
        {
            _status.ForeColor = Theme.Muted;
            _status.Text = "正在刷新…";
        }
        try
        {
            var keyword = string.IsNullOrWhiteSpace(_search.Text) ? null : _search.Text.Trim();
            _tracks = await _api.GetMusicAsync(keyword);
            _playback.SetQueue(_tracks);
            var selectedId = SelectedMusic?.Id;
            _list.BeginUpdate();
            _list.Items.Clear();
            foreach (var music in _tracks)
            {
                var row = new ListViewItem(string.IsNullOrWhiteSpace(music.Title) ? "无标题音乐" : music.Title)
                {
                    Tag = music,
                };
                _list.Items.Add(row);
            }
            _list.EndUpdate();
            if (selectedId != null)
            {
                foreach (ListViewItem row in _list.Items)
                {
                    if (row.Tag is MusicItem m && m.Id == selectedId)
                    {
                        row.Selected = true;
                        row.EnsureVisible();
                        break;
                    }
                }
            }
            var cachedCount = _tracks.Count(t => _cache.IsCached(t.Id));
            _defaultStatus = $"共 {_tracks.Count} 首 · 已缓存 {cachedCount} 首（其余可在线播放）";
            _status.ForeColor = Theme.Muted;
            _status.Text = _defaultStatus;
            if (_tracks.Count == 0)
            {
                if (!string.IsNullOrWhiteSpace(_search.Text))
                    _overlay.ShowEmpty(Icons.Search, "没有找到匹配的音乐", "换个关键词试试，或清空搜索条件", "清空搜索");
                else
                    _overlay.ShowEmpty(Icons.Music, "音乐库还是空的", "请在「网盘管理」中上传音频文件到「音乐」目录，或直接在网盘 App 增删文件");
                _overlay.BringToFront();
            }
            else
            {
                _overlay.HideState();
            }
            SyncFromPlayback();
            UpdateActionButtons();
        }
        catch (UnauthorizedException)
        {
            _onUnauthorized();
        }
        catch (Exception ex)
        {
            _defaultStatus = "";
            if (_tracks.Count == 0) _overlay.ShowError(ex.Message);
            SetStatus(ex.Message, true);
        }
        finally
        {
            _loading = false;
            if (_reloadRequested && !IsDisposed)
            {
                _reloadRequested = false;
                _ = LoadAsync();
            }
        }
    }

    private void SetStatus(string message, bool error = false, bool temporary = false)
    {
        if (IsDisposed) return;
        _statusTimer.Stop();
        _status.ForeColor = error ? Theme.Danger : Theme.Muted;
        _status.Text = message;
        if (temporary) _statusTimer.Start();
    }

    private void RefreshCacheView()
    {
        if (IsDisposed) return;
        _list.Invalidate();
        UpdateActionButtons();
        var cachedCount = _tracks.Count(t => _cache.IsCached(t.Id));
        _defaultStatus = $"共 {_tracks.Count} 首 · 已缓存 {cachedCount} 首（其余可在线播放）";
    }

    private void UpdateActionButtons()
    {
        var selected = SelectedMusic;
        var cached = selected != null && _cache.IsCached(selected.Id);
        var busy = _autoRunning;
        var currentPlaying = selected != null && _currentMusic?.Id == selected.Id && _player.IsPlaying;

        _playButton.Enabled = selected != null && !busy;
        _playButton.Text = currentPlaying ? "暂停" : "播放";
        _deleteCacheButton.Enabled = selected != null && cached && !busy;
        _autoLyricButton.Enabled = _canEdit && !busy && _tracks.Count > 0;
        _autoLyricButton.Text = _autoRunning ? "处理中…" : "自动歌词";
        _autoMetadataButton.Enabled = _canEdit && !busy && _tracks.Count > 0;
        _autoMetadataButton.Text = _autoRunning ? "处理中…" : "自动元数据";

        _menuPlay.Enabled = selected != null && !busy;
        _menuPlay.Text = currentPlaying ? "暂停" : "播放";
        _menuAutoLyric.Enabled = _canEdit && selected != null && !busy;
        _menuAutoMetadata.Enabled = _canEdit && selected != null && !busy;
        _menuDeleteCache.Enabled = selected != null && cached && !busy;

        _playToggleButton.Enabled = _currentMusic != null;
        _prevButton.Enabled = _currentMusic != null;
        _nextButton.Enabled = _currentMusic != null;
        _playToggleButton.Text = _player.IsPlaying ? Icons.Pause : Icons.Play;
        _playToggleButton.AccessibleName = _player.IsPlaying ? "暂停" : "播放";
    }

    private async Task AutoLyricsAsync(MusicItem? music)
    {
        if (!_canEdit || _autoRunning) return;
        _autoRunning = true;
        UpdateActionButtons();
        SetStatus(music == null ? "正在自动匹配全部歌词…" : $"正在自动搜索《{music.Title}》的歌词…");
        try
        {
            var result = await _api.AutoMusicLyricsAsync(music?.Id, overwrite: music != null);
            await LoadAsync();
            var summary = FormatAutoSummary("自动搜索歌词", result);
            SetStatus(summary);
            if (result.Failures.Count > 0)
            {
                var detail = string.Join("\n", result.Failures.Take(8).Select(item => $"{item.Title}：{item.Message}"));
                MessageBox.Show(this, summary + "\n" + detail, "个人工作台", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }
        catch (UnauthorizedException)
        {
            _onUnauthorized();
        }
        catch (Exception ex)
        {
            HandleError(ex);
        }
        finally
        {
            _autoRunning = false;
            if (!IsDisposed) UpdateActionButtons();
        }
    }

    private async Task AutoMetadataAsync(MusicItem? music)
    {
        if (!_canEdit || _autoRunning) return;
        var prompt = music == null
            ? "将逐首在线匹配曲目信息并重写音频标签、上传回网盘，已有元数据的歌曲会跳过；歌曲较多或文件较大时耗时较长，是否继续？"
            : $"将在线匹配《{music.Title}》的歌名、歌手、专辑与歌词，并重写音频标签后上传回网盘，是否继续？";
        if (MessageBox.Show(this, prompt, "自动编辑元数据", MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes)
        {
            return;
        }
        _autoRunning = true;
        UpdateActionButtons();
        SetStatus(music == null ? "正在自动编辑全部曲目元数据…" : $"正在自动编辑《{music.Title}》的元数据…");
        try
        {
            var result = await _api.AutoMusicMetadataAsync(music?.Id, overwrite: music != null);
            await LoadAsync();
            var summary = FormatAutoSummary("自动编辑元数据", result);
            SetStatus(summary);
            if (result.Failures.Count > 0)
            {
                var detail = string.Join("\n", result.Failures.Take(8).Select(item => $"{item.Title}：{item.Message}"));
                MessageBox.Show(this, summary + "\n" + detail, "个人工作台", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
            var refreshed = _currentMusic == null ? null : _tracks.FirstOrDefault(track => track.Id == _currentMusic.Id);
            if (refreshed != null)
            {
                _currentMusic = refreshed;
                await LoadLyricForAsync(refreshed);
            }
        }
        catch (UnauthorizedException)
        {
            _onUnauthorized();
        }
        catch (Exception ex)
        {
            HandleError(ex);
        }
        finally
        {
            _autoRunning = false;
            if (!IsDisposed) UpdateActionButtons();
        }
    }

    private static string FormatAutoSummary(string label, MusicAutoResult result)
    {
        var parts = new List<string> { $"成功 {result.Success} 首" };
        if (result.Skipped > 0) parts.Add($"跳过 {result.Skipped} 首");
        if (result.Failed > 0) parts.Add($"失败 {result.Failed} 首");
        return $"{label}完成（共 {result.Total} 首）：" + string.Join("，", parts);
    }

    private async Task LoadLyricForAsync(MusicItem music)
    {
        if (IsDisposed) return;
        _lyricMusicId = music.Id;
        _lyricLines = new List<LrcLine>();
        if (!music.HasLrc)
        {
            if (_currentMusic?.Id == music.Id)
            {
                _lyricLine.Text = "";
                _currentLyricIndex = -1;
            }
            return;
        }
        string? text = _cache.ReadLyric(music.Id);
        var cachedVersion = _cache.GetLyricVersion(music.Id);
        if (text == null || (!string.IsNullOrWhiteSpace(music.LrcVersion) &&
            !string.Equals(cachedVersion, music.LrcVersion, StringComparison.Ordinal)))
        {
            try
            {
                var fetched = await _api.DownloadMusicLrcAsync(music.Id);
                if (fetched != null)
                {
                    _cache.CommitLyric(music.Id, fetched, music.LrcVersion);
                    text = fetched;
                }
            }
            catch (UnauthorizedException)
            {
                _onUnauthorized();
                return;
            }
            catch
            {
                /* 歌词下载失败不影响播放 */
            }
        }
        if (IsDisposed || _currentMusic?.Id != music.Id) return;
        _lyricLines = text == null ? new List<LrcLine>() : LrcParser.Parse(text);
        UpdatePlayerLyric((long)_player.Position.TotalMilliseconds);
    }

    private int _currentLyricIndex = -1;

    private void UpdatePlayerLyric(long positionMs)
    {
        if (IsDisposed) return;
        if (_lyricLines.Count == 0)
        {
            _lyricLine.Text = "";
            _currentLyricIndex = -1;
            return;
        }
        var index = LrcParser.CurrentIndex(_lyricLines, positionMs);
        _currentLyricIndex = index;
        _lyricLine.Text = index >= 0 ? _lyricLines[index].Text : "";
    }

    private void ShowLyricsWindow()
    {
        if (_lyricLines.Count == 0)
        {
            SetStatus("当前歌曲暂无歌词", false, true);
            return;
        }
        using var form = new Form
        {
            Text = $"歌词 · {_currentMusic?.Title}",
            Size = new Size(420, 520),
            StartPosition = FormStartPosition.CenterParent,
            BackColor = Theme.Background,
            MinimizeBox = false,
            MaximizeBox = false,
        };
        var box = new TextBox
        {
            Multiline = true,
            ReadOnly = true,
            ScrollBars = ScrollBars.Vertical,
            Dock = DockStyle.Fill,
            BorderStyle = BorderStyle.None,
            BackColor = Theme.Surface,
            ForeColor = Theme.Text,
            Font = new Font(Theme.UiFontFamily, 10f),
            Text = string.Join(Environment.NewLine, _lyricLines.Select(line => line.Text)),
        };
        form.Controls.Add(box);
        form.ShowDialog(this);
    }

    private void DeleteLocalCache()
    {
        var music = SelectedMusic;
        if (music == null || !_cache.IsCached(music.Id)) return;
        if (MessageBox.Show(this, $"确定删除《{music.Title}》的本地缓存吗？删除后仍可在线播放。",
                "个人工作台", MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes)
        {
            return;
        }
        if (_playback.Current?.Id == music.Id)
        {
            StopPlayback();
        }
        _cache.Remove(music.Id);
        RefreshCacheView();
        SetStatus($"已删除《{music.Title}》的本地缓存", false, true);
        _list.Invalidate();
    }

    private async Task TogglePlaySelectedAsync()
    {
        var music = SelectedMusic;
        if (music == null)
        {
            if (_playback.Current != null)
            {
                _playback.TogglePause();
                UpdatePlayerView();
            }
            return;
        }
        if (_playback.Current?.Id == music.Id)
        {
            _playback.TogglePause();
            UpdatePlayerView();
            return;
        }
        await PlayTrackAsync(music);
    }

    private async Task PlayRelativeAsync(int offset)
    {
        var current = _playback.Current;
        if (current == null || _tracks.Count == 0) return;
        var index = _tracks.FindIndex(t => t.Id == current.Id);
        if (index < 0) return;
        var next = ((index + offset) % _tracks.Count + _tracks.Count) % _tracks.Count;
        await PlayTrackAsync(_tracks[next]);
    }

    private async Task PlayTrackAsync(MusicItem music)
    {
        try
        {
            _playback.SetQueue(_tracks);
            var cached = _cache.IsCached(music.Id);
            await _playback.PlayAsync(music);
            SyncFromPlayback();
            var mode = cached ? "本地播放" : "在线播放";
            _defaultStatus = $"正在{mode}《{music.Title}》";
            SetStatus($"正在{mode}《{music.Title}》");
            _list.Invalidate();
        }
        catch (Exception ex)
        {
            HandleError(new ApiException("播放失败：" + ex.Message));
        }
    }

    private void StopPlayback()
    {
        _playback.Stop();
        ResetPlayerView();
        UpdatePlayerView();
        UpdateActionButtons();
    }

    private void SyncFromPlayback()
    {
        if (IsDisposed) return;
        var current = _playback.Current;
        if (current == null)
        {
            if (_currentMusic != null) ResetPlayerView();
            return;
        }
        var same = _currentMusic?.Id == current.Id;
        _currentMusic = current;
        _nowPlaying.Text = string.IsNullOrWhiteSpace(current.Title) ? "无标题音乐" : current.Title;
        _nowSubtitle.Text = Subtitle(current);
        if (!same || _lyricMusicId != current.Id)
        {
            _lyricLines = new List<LrcLine>();
            _lyricLine.Text = "";
            _position.Text = "0:00";
            _duration.Text = FormatClock(_player.Duration);
            _seekBar.Value = 0;
            _ = LoadLyricForAsync(current);
        }
        _timer.Start();
        UpdatePlayerView();
        UpdateActionButtons();
    }

    private void ResetPlayerView()
    {
        _timer.Stop();
        _currentMusic = null;
        _lyricMusicId = null;
        _lyricLines = new List<LrcLine>();
        _lyricLine.Text = "";
        _nowPlaying.Text = "未在播放";
        _nowSubtitle.Text = "选择曲目即可在线播放，支持歌词与元数据管理";
        _position.Text = "0:00";
        _duration.Text = "0:00";
        _seekBar.Value = 0;
    }

    private void OnPlaybackEnded(string? title, Exception? error)
    {
        if (IsDisposed) return;
        ResetPlayerView();
        if (error != null)
        {
            SetStatus("播放失败：" + error.Message, true);
        }
        else if (!string.IsNullOrWhiteSpace(title))
        {
            SetStatus($"播放结束：《{title}》");
        }
        UpdatePlayerView();
        UpdateActionButtons();
    }

    private void UpdatePlayerView()
    {
        if (IsDisposed) return;
        if (_currentMusic == null)
        {
            UpdateActionButtons();
            return;
        }
        var duration = _player.Duration;
        var position = _player.Position;
        if (!_seeking && duration.TotalMilliseconds > 0)
        {
            var value = (int)Math.Round(position.TotalMilliseconds / duration.TotalMilliseconds * 1000.0);
            _seekBar.Value = Math.Max(_seekBar.Minimum, Math.Min(_seekBar.Maximum, value));
        }
        _position.Text = FormatClock(position);
        _duration.Text = FormatClock(duration);
        UpdatePlayerLyric((long)position.TotalMilliseconds);
        if (_playToggleButton.Text != (_player.IsPlaying ? Icons.Pause : Icons.Play))
        {
            _playToggleButton.Text = _player.IsPlaying ? Icons.Pause : Icons.Play;
            _playToggleButton.AccessibleName = _player.IsPlaying ? "暂停" : "播放";
        }
        var selected = SelectedMusic;
        var label = selected != null && selected.Id == _currentMusic.Id && _player.IsPlaying ? "暂停" : "播放";
        _playButton.Text = label;
        _menuPlay.Text = label;
        _list.Invalidate();
    }

    private void HandleError(Exception ex)
    {
        if (ex is UnauthorizedException)
        {
            _onUnauthorized();
            return;
        }
        SetStatus(ex.Message, true);
        if (!IsDisposed) MessageBox.Show(this, ex.Message, "个人工作台", MessageBoxButtons.OK, MessageBoxIcon.Warning);
    }

    protected override bool ProcessCmdKey(ref Message msg, Keys keyData)
    {
        if (keyData == Keys.F5)
        {
            _ = LoadAsync();
            return true;
        }
        if (keyData == (Keys.Control | Keys.F))
        {
            _search.FocusInput();
            return true;
        }
        var typing = _search.ContainsFocus;
        if (!typing)
        {
            if (keyData == Keys.Enter && _list.Focused)
            {
                _ = TogglePlaySelectedAsync();
                return true;
            }
            if (keyData == Keys.Delete)
            {
                DeleteLocalCache();
                return true;
            }
        }
        return base.ProcessCmdKey(ref msg, keyData);
    }

    private static string Subtitle(MusicItem music)
    {
        var parts = new[] { music.Artist, music.Album }
            .Where(part => !string.IsNullOrWhiteSpace(part))
            .Select(part => part!.Trim());
        var subtitle = string.Join(" · ", parts);
        return string.IsNullOrWhiteSpace(subtitle) ? "未知歌手" : subtitle;
    }

    private static string FormatClock(TimeSpan time)
    {
        if (time < TimeSpan.Zero) time = TimeSpan.Zero;
        var total = (int)time.TotalSeconds;
        var hours = total / 3600;
        var minutes = (total % 3600) / 60;
        var seconds = total % 60;
        return hours > 0 ? $"{hours}:{minutes:00}:{seconds:00}" : $"{minutes}:{seconds:00}";
    }

    private static string FormatDuration(int? seconds)
    {
        if (seconds == null || seconds <= 0) return "--:--";
        return FormatClock(TimeSpan.FromSeconds(seconds.Value));
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            _timer.Stop();
            _timer.Dispose();
            _searchDebounce.Dispose();
            _statusTimer.Dispose();
            _menu.Dispose();
            _playback.PlaybackEnded -= OnPlaybackEnded;
        }
        base.Dispose(disposing);
    }
}
