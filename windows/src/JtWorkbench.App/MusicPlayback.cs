using System;
using System.Collections.Generic;
using System.Linq;
using System.Windows.Forms;
using JtWorkbench.Core;

namespace JtWorkbench.App;

/// <summary>
/// 应用级音乐播放状态：播放器由主窗体持有，切换页面或销毁音乐页不会中断播放；
/// 音乐页与全局迷你播放条都读取同一份播放状态。
/// </summary>
internal sealed class MusicPlayback : IDisposable
{
    private readonly Control _owner;
    private readonly System.Windows.Forms.Timer _timer;
    private List<MusicItem> _queue = new();

    public MusicCacheStore Cache { get; }
    public MusicPlayer Player { get; } = new();
    public MusicItem? Current { get; private set; }
    public IReadOnlyList<MusicItem> Queue => _queue;

    public event Action? StateChanged;
    public event Action? Tick;
    public event Action<string?, Exception?>? PlaybackEnded;

    public MusicPlayback(Control owner, MusicCacheStore cache)
    {
        _owner = owner;
        Cache = cache;
        Player.PlaybackEnded += OnPlayerPlaybackEnded;
        _timer = new System.Windows.Forms.Timer { Interval = 500 };
        _timer.Tick += (_, _) =>
        {
            if (Current != null) Tick?.Invoke();
        };
    }

    public void SetQueue(IEnumerable<MusicItem> tracks)
    {
        _queue = tracks.ToList();
    }

    public void Play(MusicItem music)
    {
        var path = Cache.GetAudioPath(music.Id);
        if (string.IsNullOrWhiteSpace(path))
        {
            throw new ApiException("请先同步下载到本地后再播放");
        }
        try
        {
            Player.Play(path!);
        }
        catch
        {
            _timer.Stop();
            if (Current != null)
            {
                Current = null;
                StateChanged?.Invoke();
            }
            throw;
        }
        Current = music;
        if (!_timer.Enabled) _timer.Start();
        StateChanged?.Invoke();
    }

    public void TogglePause()
    {
        if (Current == null) return;
        Player.TogglePause();
        StateChanged?.Invoke();
    }

    public bool PlayRelative(int offset)
    {
        if (Current == null || _queue.Count == 0) return false;
        var index = _queue.FindIndex(t => t.Id == Current.Id);
        if (index < 0) return false;
        for (var step = 1; step <= _queue.Count; step++)
        {
            var candidate = _queue[((index + offset * step) % _queue.Count + _queue.Count) % _queue.Count];
            if (!Cache.IsCached(candidate.Id)) continue;
            Play(candidate);
            return true;
        }
        return false;
    }

    public void Stop()
    {
        _timer.Stop();
        Player.Stop();
        if (Current == null) return;
        Current = null;
        StateChanged?.Invoke();
    }

    private void OnPlayerPlaybackEnded(Exception? error)
    {
        var title = Current?.Title;
        Post(() =>
        {
            _timer.Stop();
            Current = null;
            PlaybackEnded?.Invoke(title, error);
            StateChanged?.Invoke();
        });
    }

    private void Post(Action action)
    {
        try
        {
            if (_owner.IsDisposed) return;
            if (_owner.IsHandleCreated)
            {
                _owner.BeginInvoke(action);
            }
            else
            {
                action();
            }
        }
        catch
        {
            /* 窗体已销毁时忽略 */
        }
    }

    public void Dispose()
    {
        _timer.Stop();
        _timer.Dispose();
        Player.PlaybackEnded -= OnPlayerPlaybackEnded;
        Player.Dispose();
    }
}
