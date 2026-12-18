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
    private readonly MusicCacheStore _cache;
    private readonly MusicPlayer _player = new();
    private readonly TextBox _search;
    private readonly ListView _list;
    private readonly Label _status;
    private readonly Label _nowPlaying;
    private readonly Label _position;
    private readonly Label _duration;
    private readonly TrackBar _seekBar;
    private readonly Button _syncButton;
    private readonly Button _syncAllButton;
    private readonly Button _playButton;
    private readonly Button _deleteCacheButton;
    private readonly Panel _playerPanel;
    private readonly System.Windows.Forms.Timer _timer;
    private List<MusicItem> _tracks = new();
    private MusicItem? _currentMusic;
    private bool _syncing;
    private bool _syncingAll;
    private bool _seeking;

    public MusicPage(JtApiClient api, Action onUnauthorized, MusicCacheStore? cache = null)
    {
        _api = api;
        _onUnauthorized = onUnauthorized;
        _cache = cache ?? MusicCacheStore.CreateDefault();
        BackColor = Theme.Background;

        var toolbar = new FlowLayoutPanel
        {
            Dock = DockStyle.Top,
            Height = 48,
            Padding = new Padding(0, 8, 0, 4),
            WrapContents = false,
            BackColor = Theme.Background,
        };
        _search = Theme.CreateTextBox();
        _search.Width = 220;
        _search.KeyDown += async (_, e) => { if (e.KeyCode == Keys.Enter) { e.SuppressKeyPress = true; await LoadAsync(); } };
        var searchButton = Theme.CreateButton("搜索");
        searchButton.Click += async (_, _) => await LoadAsync();
        _syncButton = Theme.CreateButton("同步下载");
        _syncButton.Click += async (_, _) => await SyncSelectedAsync();
        _syncAllButton = Theme.CreateButton("同步全部");
        _syncAllButton.Click += async (_, _) => await SyncAllAsync();
        _playButton = Theme.CreateButton("播放");
        _playButton.Click += (_, _) => TogglePlaySelected();
        _deleteCacheButton = Theme.CreateButton("删除本地");
        _deleteCacheButton.Click += (_, _) => DeleteLocalCache();
        var refresh = Theme.CreateButton("刷新");
        refresh.Click += async (_, _) => await LoadAsync();
        toolbar.Controls.AddRange(new Control[]
        {
            _search, searchButton, _syncButton, _syncAllButton, _playButton, _deleteCacheButton, refresh,
        });

        _status = new Label
        {
            Dock = DockStyle.Top,
            Height = 24,
            ForeColor = Theme.Muted,
            TextAlign = ContentAlignment.MiddleLeft,
        };

        _list = Theme.CreateListView();
        _list.Dock = DockStyle.Fill;
        _list.Columns.Add("歌名", 260);
        _list.Columns.Add("歌手", 130);
        _list.Columns.Add("专辑", 130);
        _list.Columns.Add("时长", 64);
        _list.Columns.Add("格式", 64);
        _list.Columns.Add("大小", 80);
        _list.Columns.Add("本地缓存", 160);
        _list.DoubleClick += (_, _) => OpenSelected();
        _list.SelectedIndexChanged += (_, _) => UpdateActionButtons();

        _playerPanel = new Panel
        {
            Dock = DockStyle.Bottom,
            Height = 86,
            BackColor = Theme.Surface,
            Padding = new Padding(8),
        };
        _nowPlaying = new Label
        {
            Text = "未在播放",
            ForeColor = Theme.Text,
            Font = new Font("Microsoft YaHei UI", 10f, FontStyle.Bold),
            AutoEllipsis = true,
            Location = new Point(8, 6),
            Size = new Size(600, 24),
            Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right,
        };
        _seekBar = new TrackBar
        {
            Minimum = 0,
            Maximum = 1000,
            TickStyle = TickStyle.None,
            Location = new Point(8, 30),
            Size = new Size(600, 28),
            Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right,
        };
        _seekBar.MouseDown += (_, _) => _seeking = true;
        _seekBar.MouseUp += (_, _) =>
        {
            _seeking = false;
            if (_currentMusic == null) return;
            var total = _player.Duration.TotalMilliseconds;
            if (total > 0) _player.Position = TimeSpan.FromMilliseconds(_seekBar.Value / 1000.0 * total);
        };
        _position = new Label
        {
            Text = "0:00",
            ForeColor = Theme.Muted,
            AutoSize = true,
            Location = new Point(8, 62),
        };
        _duration = new Label
        {
            Text = "0:00",
            ForeColor = Theme.Muted,
            AutoSize = true,
            Location = new Point(600, 62),
            Anchor = AnchorStyles.Top | AnchorStyles.Right,
        };
        _playerPanel.Controls.AddRange(new Control[] { _nowPlaying, _seekBar, _position, _duration });
        _playerPanel.Resize += (_, _) => LayoutPlayerPanel();

        _timer = new System.Windows.Forms.Timer { Interval = 500 };
        _timer.Tick += (_, _) => UpdatePlayerView();

        _player.PlaybackEnded += OnPlaybackEnded;

        Controls.Add(_list);
        Controls.Add(_playerPanel);
        Controls.Add(_status);
        Controls.Add(toolbar);
        Load += async (_, _) => await LoadAsync();
        LayoutPlayerPanel();
    }

    internal int ItemCountForSmoke => _tracks.Count;
    internal bool HasDownloadedForSmoke(string musicId) => _cache.IsCached(musicId);

    private MusicItem? SelectedMusic =>
        _list.SelectedItems.Count > 0 ? _list.SelectedItems[0].Tag as MusicItem : null;

    private void LayoutPlayerPanel()
    {
        var width = Math.Max(160, _playerPanel.ClientSize.Width - 16);
        _nowPlaying.Width = width;
        _seekBar.Width = Math.Max(120, width - 8);
        _duration.Left = Math.Max(8, _playerPanel.ClientSize.Width - _duration.Width - 12);
    }

    private async Task LoadAsync()
    {
        _status.Text = "加载中…";
        try
        {
            _tracks = await _api.GetMusicAsync(string.IsNullOrWhiteSpace(_search.Text) ? null : _search.Text);
            _list.BeginUpdate();
            _list.Items.Clear();
            foreach (var music in _tracks)
            {
                var row = new ListViewItem(music.Title) { Tag = music };
                row.SubItems.Add(music.Artist ?? "");
                row.SubItems.Add(music.Album ?? "");
                row.SubItems.Add(FormatDuration(music.Duration));
                row.SubItems.Add(string.IsNullOrWhiteSpace(music.Format) ? "" : music.Format!.ToUpperInvariant());
                row.SubItems.Add(music.Size is { } size && size > 0 ? BookCacheStore.FormatSize(size) : "—");
                row.SubItems.Add(CacheLabel(music));
                _list.Items.Add(row);
            }
            _list.EndUpdate();
            var cachedCount = _tracks.Count(t => _cache.IsCached(t.Id));
            _status.Text = $"共 {_tracks.Count} 首 · 已同步 {cachedCount} 首（先同步下载后即可离线播放）";
            UpdateActionButtons();
        }
        catch (Exception ex) { HandleError(ex); }
    }

    private string CacheLabel(MusicItem music)
    {
        var entry = _cache.GetCached(music.Id);
        if (entry == null) return "未同步";
        var size = BookCacheStore.FormatSize(entry.Size);
        return MusicCacheStore.IsStale(entry, music.Version) ? $"有新版本 · {size}" : $"已同步 · {size}";
    }

    private void RefreshCacheView()
    {
        foreach (ListViewItem item in _list.Items)
        {
            if (item.Tag is MusicItem music && item.SubItems.Count > 6)
            {
                item.SubItems[6].Text = CacheLabel(music);
            }
        }
        UpdateActionButtons();
    }

    private void UpdateActionButtons()
    {
        var selected = SelectedMusic;
        var cached = selected != null && _cache.IsCached(selected.Id);
        var entry = cached ? _cache.GetCached(selected!.Id) : null;
        var stale = MusicCacheStore.IsStale(entry, selected?.Version);
        var busy = _syncing;
        _syncButton.Enabled = selected != null && !busy;
        _syncButton.Text = busy ? "同步中…" : (cached && stale ? "更新缓存" : "同步下载");
        _syncAllButton.Enabled = !busy && _tracks.Count > 0;
        _syncAllButton.Text = _syncingAll ? "同步中…" : "同步全部";
        _playButton.Enabled = selected != null && cached && (!busy || _currentMusic?.Id == selected!.Id);
        _playButton.Text = selected != null && _currentMusic?.Id == selected.Id && _player.IsPlaying ? "暂停" : "播放";
        _deleteCacheButton.Enabled = selected != null && cached && !busy;
    }

    private async Task SyncSelectedAsync()
    {
        var music = SelectedMusic;
        if (music == null || _syncing) return;
        _syncing = true;
        _syncingAll = false;
        UpdateActionButtons();
        try
        {
            await DownloadCoreAsync(music, showDialog: true);
        }
        finally
        {
            _syncing = false;
            if (!IsDisposed) UpdateActionButtons();
        }
    }

    private async Task SyncAllAsync()
    {
        if (_syncing) return;
        var targets = _tracks.Where(track =>
        {
            var cached = _cache.GetCached(track.Id);
            return cached == null || MusicCacheStore.IsStale(cached, track.Version);
        }).ToList();
        if (targets.Count == 0)
        {
            _status.Text = "全部音乐已同步到本地";
            return;
        }
        _syncing = true;
        _syncingAll = true;
        UpdateActionButtons();
        var success = 0;
        var failed = 0;
        try
        {
            for (var i = 0; i < targets.Count; i++)
            {
                _status.Text = $"正在同步 {i + 1}/{targets.Count}：{targets[i].Title}";
                if (await DownloadCoreAsync(targets[i], showDialog: false)) success++;
                else failed++;
            }
        }
        finally
        {
            _syncing = false;
            _syncingAll = false;
            if (!IsDisposed)
            {
                UpdateActionButtons();
                if (!IsDisposed) _status.Text = $"同步完成：成功 {success} 首" + (failed > 0 ? $"，失败 {failed} 首" : "");
            }
        }
    }

    private async Task<bool> DownloadCoreAsync(MusicItem music, bool showDialog)
    {
        var temp = _cache.CreateTempPath(music.Id);
        _status.Text = $"正在同步《{music.Title}》…";
        var progress = new Progress<DownloadProgress>(p =>
        {
            if (IsDisposed) return;
            _status.Text = p.Percent is { } pct
                ? $"正在同步《{music.Title}》 {Math.Round(pct):0}%（{BookCacheStore.FormatSize(p.BytesReceived)} / {(p.TotalBytes is { } total ? BookCacheStore.FormatSize(total) : "?")}）"
                : $"正在同步《{music.Title}》 {BookCacheStore.FormatSize(p.BytesReceived)}";
        });
        try
        {
            var downloaded = await _api.DownloadMusicToFileAsync(music.Id, temp, progress);
            var ext = MusicCacheStore.ResolveExtension(music.Format, music.Filename);
            var entry = _cache.Commit(music.Id, temp, downloaded.Version, ext);
            RefreshCacheView();
            _status.Text = $"已同步《{music.Title}》 {BookCacheStore.FormatSize(entry.Size)}";
            return true;
        }
        catch (Exception ex)
        {
            try { if (File.Exists(temp)) File.Delete(temp); } catch { }
            if (showDialog) HandleError(ex);
            else if (ex is UnauthorizedException) _onUnauthorized();
            else if (!IsDisposed) _status.Text = $"同步《{music.Title}》失败：{ex.Message}";
            return false;
        }
    }

    private void DeleteLocalCache()
    {
        var music = SelectedMusic;
        if (music == null || _syncing || !_cache.IsCached(music.Id)) return;
        if (MessageBox.Show(this, $"确定删除《{music.Title}》的本地缓存吗？删除后需要重新同步下载才能播放。",
                "个人工作台", MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes)
        {
            return;
        }
        if (_currentMusic?.Id == music.Id)
        {
            StopPlayback();
        }
        _cache.Remove(music.Id);
        RefreshCacheView();
        _status.Text = $"已删除《{music.Title}》的本地缓存";
    }

    private void OpenSelected()
    {
        var music = SelectedMusic;
        if (music == null) return;
        if (!_cache.IsCached(music.Id))
        {
            _status.Text = "请先同步下载到本地后再播放";
            MessageBox.Show(this, "请先点击「同步下载」把音乐缓存到本地，然后再播放。",
                "个人工作台", MessageBoxButtons.OK, MessageBoxIcon.Information);
            return;
        }
        if (_currentMusic?.Id == music.Id)
        {
            _player.TogglePause();
            UpdatePlayerView();
            return;
        }
        PlayTrack(music);
    }

    private void TogglePlaySelected()
    {
        var music = SelectedMusic;
        if (music == null || !_cache.IsCached(music.Id)) return;
        if (_currentMusic?.Id == music.Id)
        {
            _player.TogglePause();
            UpdatePlayerView();
            return;
        }
        PlayTrack(music);
    }

    private void PlayTrack(MusicItem music)
    {
        var path = _cache.GetAudioPath(music.Id);
        if (string.IsNullOrWhiteSpace(path))
        {
            _status.Text = "请先同步下载到本地后再播放";
            return;
        }
        try
        {
            _player.Play(path!);
            _currentMusic = music;
            _nowPlaying.Text = Subtitle(music);
            _position.Text = "0:00";
            _duration.Text = FormatClock(_player.Duration);
            _seekBar.Value = 0;
            _timer.Start();
            _status.Text = $"正在播放《{music.Title}》";
            UpdateActionButtons();
        }
        catch (Exception ex)
        {
            HandleError(new ApiException("播放失败：" + ex.Message));
        }
    }

    private void StopPlayback()
    {
        _timer.Stop();
        _player.Stop();
        _currentMusic = null;
        _nowPlaying.Text = "未在播放";
        _position.Text = "0:00";
        _duration.Text = "0:00";
        _seekBar.Value = 0;
        UpdateActionButtons();
    }

    private void OnPlaybackEnded(Exception? error)
    {
        if (IsDisposed) return;
        try
        {
            BeginInvoke((Action)(() =>
            {
                if (IsDisposed) return;
                var title = _currentMusic?.Title;
                _timer.Stop();
                _currentMusic = null;
                _nowPlaying.Text = "未在播放";
                _position.Text = "0:00";
                _duration.Text = "0:00";
                _seekBar.Value = 0;
                if (error != null)
                {
                    _status.Text = "播放失败：" + error.Message;
                    MessageBox.Show(this, "播放失败：" + error.Message, "个人工作台", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                }
                else if (!string.IsNullOrWhiteSpace(title))
                {
                    _status.Text = $"播放结束：《{title}》";
                }
                UpdateActionButtons();
            }));
        }
        catch
        {
            /* 窗体已销毁时忽略 */
        }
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
        _playButton.Text = _player.IsPlaying ? "暂停" : "播放";
    }

    private void HandleError(Exception ex)
    {
        if (ex is UnauthorizedException)
        {
            _onUnauthorized();
            return;
        }
        _status.Text = ex.Message;
        if (!IsDisposed) MessageBox.Show(this, ex.Message, "个人工作台", MessageBoxButtons.OK, MessageBoxIcon.Warning);
    }

    private static string Subtitle(MusicItem music)
    {
        var parts = new[] { music.Artist, music.Album }
            .Where(part => !string.IsNullOrWhiteSpace(part))
            .Select(part => part!.Trim());
        var subtitle = string.Join(" · ", parts);
        return string.IsNullOrWhiteSpace(subtitle) ? music.Title : $"{music.Title} — {subtitle}";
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
            _player.PlaybackEnded -= OnPlaybackEnded;
            _player.Dispose();
        }
        base.Dispose(disposing);
    }
}
