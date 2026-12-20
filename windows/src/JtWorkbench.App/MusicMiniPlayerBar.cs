using System;
using System.Drawing;
using System.Linq;
using System.Threading.Tasks;
using System.Windows.Forms;
using JtWorkbench.Core;

namespace JtWorkbench.App;

/// <summary>
/// 常驻主窗体底部的迷你播放条：离开音乐页后仍显示当前歌曲，并支持播放/暂停与上一首/下一首。
/// </summary>
internal sealed class MusicMiniPlayerBar : UserControl
{
    private readonly MusicPlayback _playback;
    private readonly CardPanel _card;
    private readonly Label _title;
    private readonly Label _subtitle;
    private readonly Label _time;
    private readonly Button _prevButton;
    private readonly Button _toggleButton;
    private readonly Button _nextButton;

    public event EventHandler? OpenMusicRequested;

    public MusicMiniPlayerBar(MusicPlayback playback)
    {
        _playback = playback;
        BackColor = Theme.Background;
        Height = 68;
        Padding = new Padding(0, 6, 0, 4);

        _card = new CardPanel
        {
            Dock = DockStyle.Fill,
            CornerRadius = 12,
            Padding = new Padding(0),
        };
        _title = new Label
        {
            Text = "",
            ForeColor = Theme.Text,
            Font = new Font(Theme.UiFontFamily, 10f, FontStyle.Bold),
            AutoSize = false,
            BackColor = Color.Transparent,
            AutoEllipsis = true,
            TextAlign = ContentAlignment.MiddleLeft,
            Cursor = Cursors.Hand,
        };
        _subtitle = new Label
        {
            Text = "",
            ForeColor = Theme.Muted,
            Font = Theme.SmallFont,
            AutoSize = false,
            BackColor = Color.Transparent,
            AutoEllipsis = true,
            TextAlign = ContentAlignment.MiddleLeft,
            Cursor = Cursors.Hand,
        };
        _time = new Label
        {
            Text = "",
            ForeColor = Theme.Subtle,
            Font = Theme.SmallFont,
            AutoSize = false,
            BackColor = Color.Transparent,
            TextAlign = ContentAlignment.MiddleRight,
        };
        _prevButton = Theme.CreateIconButton(Icons.Previous, "上一首", "上一首", ButtonKind.Secondary);
        _prevButton.Size = new Size(34, 34);
        _prevButton.Click += async (_, _) => await PlayRelativeAsync(-1);
        _toggleButton = Theme.CreateIconButton(Icons.Play, "播放或暂停", "播放 / 暂停", ButtonKind.Primary);
        _toggleButton.Size = new Size(42, 34);
        _toggleButton.Click += (_, _) => _playback.TogglePause();
        _nextButton = Theme.CreateIconButton(Icons.Next, "下一首", "下一首", ButtonKind.Secondary);
        _nextButton.Size = new Size(34, 34);
        _nextButton.Click += async (_, _) => await PlayRelativeAsync(1);

        _title.Click += (_, _) => OpenMusicRequested?.Invoke(this, EventArgs.Empty);
        _subtitle.Click += (_, _) => OpenMusicRequested?.Invoke(this, EventArgs.Empty);
        _card.Click += (_, _) => OpenMusicRequested?.Invoke(this, EventArgs.Empty);

        _card.Controls.AddRange(new Control[]
        {
            _title, _subtitle, _time, _prevButton, _toggleButton, _nextButton,
        });
        Controls.Add(_card);
        _card.Resize += (_, _) => LayoutControls();

        _playback.StateChanged += OnPlaybackChanged;
        _playback.Tick += OnPlaybackChanged;
        RefreshState();
    }

    private async Task PlayRelativeAsync(int offset)
    {
        try
        {
            if (!await _playback.PlayRelativeAsync(offset)) RefreshState();
        }
        catch (Exception ex)
        {
            if (IsDisposed) return;
            MessageBox.Show(FindForm(), "播放失败：" + ex.Message, "个人工作台", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }
    }

    public void RefreshState()
    {
        if (IsDisposed) return;
        var track = _playback.Current;
        if (track == null)
        {
            _title.Text = "";
            _subtitle.Text = "";
            _time.Text = "";
            _prevButton.Enabled = false;
            _toggleButton.Enabled = false;
            _nextButton.Enabled = false;
            return;
        }
        _title.Text = string.IsNullOrWhiteSpace(track.Title) ? "无标题音乐" : track.Title;
        var subtitle = string.Join(" · ", new[] { track.Artist, track.Album }
            .Where(part => !string.IsNullOrWhiteSpace(part))
            .Select(part => part!.Trim()));
        _subtitle.Text = string.IsNullOrWhiteSpace(subtitle) ? "未知歌手" : subtitle;
        var duration = _playback.Player.Duration;
        var position = _playback.Player.Position;
        _time.Text = $"{FormatClock(position)} / {FormatClock(duration)}";
        _prevButton.Enabled = true;
        _toggleButton.Enabled = true;
        _nextButton.Enabled = true;
        _toggleButton.Text = _playback.Player.IsPlaying ? Icons.Pause : Icons.Play;
        _toggleButton.AccessibleName = _playback.Player.IsPlaying ? "暂停" : "播放";
        LayoutControls();
    }

    private void OnPlaybackChanged()
    {
        if (IsDisposed) return;
        RefreshState();
    }

    private void LayoutControls()
    {
        var w = _card.ClientSize.Width;
        var h = _card.ClientSize.Height;
        if (w <= 0 || h <= 0) return;
        var nextX = w - 12 - 34;
        var toggleX = nextX - 6 - 42;
        var prevX = toggleX - 6 - 34;
        var timeW = 96;
        var timeX = prevX - 10 - timeW;
        _nextButton.SetBounds(nextX, (h - 34) / 2, 34, 34);
        _toggleButton.SetBounds(toggleX, (h - 34) / 2, 42, 34);
        _prevButton.SetBounds(prevX, (h - 34) / 2, 34, 34);
        _time.SetBounds(timeX, (h - 20) / 2, timeW, 20);
        var textW = Math.Max(80, timeX - 16);
        _title.SetBounds(16, 8, textW, 22);
        _subtitle.SetBounds(16, 30, textW, 18);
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

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            _playback.StateChanged -= OnPlaybackChanged;
            _playback.Tick -= OnPlaybackChanged;
        }
        base.Dispose(disposing);
    }
}
