using System;
using NAudio.Wave;

namespace JtWorkbench.App;

/// <summary>
/// 基于 NAudio 的本地音频播放器：MediaFoundationReader 解码 + WaveOutEvent 输出。
/// 只接受本地文件路径，不直接播放远端 URL。
/// </summary>
internal sealed class MusicPlayer : IDisposable
{
    private readonly object _sync = new();
    private WaveOutEvent? _output;
    private MediaFoundationReader? _reader;
    private string? _currentPath;

    public event Action<Exception?>? PlaybackEnded;

    public string? CurrentPath
    {
        get { lock (_sync) return _currentPath; }
    }

    public bool IsPlaying
    {
        get
        {
            lock (_sync)
            {
                return _output != null && _output.PlaybackState == PlaybackState.Playing;
            }
        }
    }

    public bool IsPaused
    {
        get
        {
            lock (_sync)
            {
                return _output != null && _output.PlaybackState == PlaybackState.Paused;
            }
        }
    }

    public TimeSpan Duration
    {
        get
        {
            lock (_sync)
            {
                return _reader?.TotalTime ?? TimeSpan.Zero;
            }
        }
    }

    public TimeSpan Position
    {
        get
        {
            lock (_sync)
            {
                return _reader?.CurrentTime ?? TimeSpan.Zero;
            }
        }
        set
        {
            lock (_sync)
            {
                if (_reader == null) return;
                var total = _reader.TotalTime;
                var target = value;
                if (target < TimeSpan.Zero) target = TimeSpan.Zero;
                if (target > total) target = total;
                _reader.CurrentTime = target;
            }
        }
    }

    public void Play(string path)
    {
        lock (_sync)
        {
            StopInternal();
            var reader = new MediaFoundationReader(path);
            var output = new WaveOutEvent();
            try
            {
                output.Init(reader);
            }
            catch
            {
                output.Dispose();
                reader.Dispose();
                throw;
            }
            _reader = reader;
            _output = output;
            _currentPath = path;
            output.PlaybackStopped += OnPlaybackStopped;
            output.Play();
        }
    }

    public void TogglePause()
    {
        lock (_sync)
        {
            if (_output == null) return;
            if (_output.PlaybackState == PlaybackState.Playing)
            {
                _output.Pause();
            }
            else if (_output.PlaybackState == PlaybackState.Paused)
            {
                _output.Play();
            }
        }
    }

    public void Stop()
    {
        lock (_sync)
        {
            StopInternal();
        }
    }

    private void StopInternal()
    {
        var output = _output;
        var reader = _reader;
        _output = null;
        _reader = null;
        _currentPath = null;
        if (output != null)
        {
            output.PlaybackStopped -= OnPlaybackStopped;
            try { output.Stop(); } catch { /* 忽略停止设备异常 */ }
            output.Dispose();
        }
        reader?.Dispose();
    }

    private void OnPlaybackStopped(object? sender, StoppedEventArgs e)
    {
        Exception? error = e.Exception;
        WaveOutEvent? finishedOutput = sender as WaveOutEvent;
        lock (_sync)
        {
            // 主动 Stop 时字段已置空，这里仅处理自然播放结束或错误
            if (!ReferenceEquals(sender, _output)) return;
            var reader = _reader;
            _output = null;
            _reader = null;
            _currentPath = null;
            if (finishedOutput != null)
            {
                finishedOutput.PlaybackStopped -= OnPlaybackStopped;
            }
            try { finishedOutput?.Dispose(); } catch { /* 忽略释放异常 */ }
            reader?.Dispose();
        }
        PlaybackEnded?.Invoke(error);
    }

    public void Dispose()
    {
        lock (_sync)
        {
            StopInternal();
        }
    }
}
