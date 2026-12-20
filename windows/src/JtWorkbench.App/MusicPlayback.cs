using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using JtWorkbench.Core;

namespace JtWorkbench.App;

/// <summary>
/// 应用级音乐播放状态：播放器由主窗体持有，切换页面或销毁音乐页不会中断播放；
/// 音乐页与全局迷你播放条都读取同一份播放状态。已下载歌曲优先本地播放，未下载歌曲走在线流媒体。
/// </summary>
internal sealed class MusicPlayback : IDisposable
{
    private readonly Control _owner;
    private readonly JtApiClient _api;
    private readonly System.Windows.Forms.Timer _timer;
    private List<MusicItem> _queue = new();
    private readonly object _playSync = new();
    private CancellationTokenSource? _loadCts;
    private int _playSeq;
    private bool _disposed;

    public MusicCacheStore Cache { get; }
    public MusicPlayer Player { get; } = new();
    public MusicItem? Current { get; private set; }
    public bool IsLoading { get; private set; }
    public bool IsStreaming { get; private set; }
    public IReadOnlyList<MusicItem> Queue => _queue;

    public event Action? StateChanged;
    public event Action? Tick;
    public event Action<string?, Exception?>? PlaybackEnded;

    public MusicPlayback(Control owner, JtApiClient api, MusicCacheStore cache)
    {
        _owner = owner;
        _api = api;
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

    public async Task PlayAsync(MusicItem music)
    {
        CancelPendingLoad();
        var cts = new CancellationTokenSource();
        var token = cts.Token;
        _loadCts = cts;
        var seq = ++_playSeq;
        _timer.Stop();
        lock (_playSync) Player.Stop();
        Current = music;
        IsLoading = true;
        IsStreaming = false;
        StateChanged?.Invoke();

        var path = Cache.GetAudioPath(music.Id);
        try
        {
            if (!string.IsNullOrWhiteSpace(path))
            {
                lock (_playSync)
                {
                    if (token.IsCancellationRequested || seq != _playSeq) return;
                    Player.Play(path!);
                }
                IsStreaming = false;
            }
            else
            {
                var stream = await _api.OpenMusicStreamAsync(music.Id, token);
                if (token.IsCancellationRequested || seq != _playSeq)
                {
                    stream.Dispose();
                    return;
                }
                try
                {
                    await Task.Run(() =>
                    {
                        lock (_playSync)
                        {
                            token.ThrowIfCancellationRequested();
                            Player.Play(stream);
                        }
                    }, CancellationToken.None);
                }
                catch
                {
                    try { stream.Dispose(); } catch { /* 忽略释放异常 */ }
                    throw;
                }
                if (token.IsCancellationRequested || seq != _playSeq) return;
                IsStreaming = true;
            }
            IsLoading = false;
            if (!_timer.Enabled) _timer.Start();
            StateChanged?.Invoke();
        }
        catch (OperationCanceledException)
        {
            if (seq == _playSeq)
            {
                _timer.Stop();
                IsLoading = false;
                IsStreaming = false;
                StateChanged?.Invoke();
            }
        }
        catch
        {
            if (seq == _playSeq)
            {
                _timer.Stop();
                lock (_playSync) Player.Stop();
                Current = null;
                IsLoading = false;
                IsStreaming = false;
                StateChanged?.Invoke();
            }
            throw;
        }
        finally
        {
            if (ReferenceEquals(_loadCts, cts)) _loadCts = null;
            cts.Dispose();
        }
    }

    public void TogglePause()
    {
        if (Current == null) return;
        Player.TogglePause();
        StateChanged?.Invoke();
    }

    public async Task<bool> PlayRelativeAsync(int offset)
    {
        if (Current == null || _queue.Count == 0) return false;
        var index = _queue.FindIndex(t => t.Id == Current.Id);
        if (index < 0) return false;
        var next = ((index + offset) % _queue.Count + _queue.Count) % _queue.Count;
        await PlayAsync(_queue[next]);
        return true;
    }

    public void Stop()
    {
        CancelPendingLoad();
        _playSeq++;
        _timer.Stop();
        lock (_playSync) Player.Stop();
        IsLoading = false;
        IsStreaming = false;
        if (Current == null) return;
        Current = null;
        StateChanged?.Invoke();
    }

    private void CancelPendingLoad()
    {
        var cts = _loadCts;
        _loadCts = null;
        try
        {
            cts?.Cancel();
        }
        catch
        {
            /* 忽略取消异常 */
        }
    }

    private void OnPlayerPlaybackEnded(Exception? error)
    {
        var title = Current?.Title;
        Post(() =>
        {
            _timer.Stop();
            Current = null;
            IsLoading = false;
            IsStreaming = false;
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
        if (_disposed) return;
        _disposed = true;
        CancelPendingLoad();
        _playSeq++;
        _timer.Stop();
        _timer.Dispose();
        lock (_playSync)
        {
            Player.PlaybackEnded -= OnPlayerPlaybackEnded;
            Player.Dispose();
        }
    }
}
