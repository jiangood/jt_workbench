using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;

namespace JtWorkbench.Core;

/// <summary>
/// 基于 HTTP Range 的可定位只读流：按需从服务端流式读取音频，不落本地文件；
/// 供 NAudio StreamMediaFoundationReader 在线播放使用。
/// </summary>
public sealed class HttpRangeStream : Stream
{
    private readonly long _length;
    private readonly Func<HttpRequestMessage> _requestFactory;
    private readonly HttpClient _httpClient;
    private readonly object _sync = new();
    private HttpResponseMessage? _response;
    private Stream? _responseStream;
    private long _skipRemaining;
    private long _position;
    private bool _disposed;

    public HttpRangeStream(long length, Func<HttpRequestMessage> requestFactory, HttpClient httpClient)
    {
        if (length < 0) throw new ArgumentOutOfRangeException(nameof(length));
        _length = length;
        _requestFactory = requestFactory ?? throw new ArgumentNullException(nameof(requestFactory));
        _httpClient = httpClient ?? throw new ArgumentNullException(nameof(httpClient));
    }

    public override bool CanRead => !_disposed;
    public override bool CanSeek => !_disposed;
    public override bool CanWrite => false;

    public override long Length
    {
        get
        {
            lock (_sync)
            {
                return _length;
            }
        }
    }

    public override long Position
    {
        get
        {
            lock (_sync)
            {
                return _position;
            }
        }
        set => Seek(value, SeekOrigin.Begin);
    }

    public override int Read(byte[] buffer, int offset, int count)
    {
        if (buffer == null) throw new ArgumentNullException(nameof(buffer));
        if (offset < 0 || count < 0 || offset + count > buffer.Length)
        {
            throw new ArgumentOutOfRangeException(nameof(offset));
        }
        if (count == 0) return 0;

        lock (_sync)
        {
            if (_disposed) throw new ObjectDisposedException(nameof(HttpRangeStream));
            if (_position >= _length) return 0;

            for (var attempt = 0; attempt < 2; attempt++)
            {
                if (_responseStream == null) OpenAt(_position);
                var stream = _responseStream;
                if (stream == null) return 0;

                try
                {
                    while (_skipRemaining > 0)
                    {
                        var skipSize = (int)Math.Min(_skipRemaining, 16 * 1024);
                        var scratch = new byte[skipSize];
                        var skipped = stream.ReadAsync(scratch, 0, skipSize).GetAwaiter().GetResult();
                        if (skipped <= 0) break;
                        _skipRemaining -= skipped;
                    }
                    if (_skipRemaining > 0)
                    {
                        CloseResponse();
                        continue;
                    }
                    var toRead = (int)Math.Min(count, _length - _position);
                    if (toRead <= 0) return 0;
                    var read = stream.ReadAsync(buffer, offset, toRead).GetAwaiter().GetResult();
                    if (read > 0)
                    {
                        _position += read;
                        return read;
                    }
                }
                catch (UnauthorizedException)
                {
                    CloseResponse();
                    throw;
                }
                catch (Exception ex) when (ex is IOException || ex is HttpRequestException)
                {
                    CloseResponse();
                    if (attempt == 1) throw new IOException("读取音乐流失败：" + ex.Message, ex);
                    continue;
                }
                if (_position >= _length) return 0;
                CloseResponse();
            }
            return 0;
        }
    }

    public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        return Task.Run(() => Read(buffer, offset, count), cancellationToken);
    }

    public override long Seek(long offset, SeekOrigin origin)
    {
        lock (_sync)
        {
            if (_disposed) throw new ObjectDisposedException(nameof(HttpRangeStream));
            long target;
            switch (origin)
            {
                case SeekOrigin.Begin:
                    target = offset;
                    break;
                case SeekOrigin.Current:
                    target = _position + offset;
                    break;
                case SeekOrigin.End:
                    target = _length + offset;
                    break;
                default:
                    throw new ArgumentOutOfRangeException(nameof(origin));
            }
            if (target < 0) throw new IOException("无法定位到流起始位置之前");
            if (target != _position)
            {
                CloseResponse();
                _position = target;
            }
            return _position;
        }
    }

    public override void Flush()
    {
    }

    public override void SetLength(long value) => throw new NotSupportedException();

    public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();

    private void OpenAt(long position)
    {
        CloseResponse();
        var request = _requestFactory();
        request.Headers.Range = new RangeHeaderValue(position, null);
        HttpResponseMessage response;
        try
        {
            response = _httpClient.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, CancellationToken.None)
                .GetAwaiter().GetResult();
        }
        catch (Exception ex) when (ex is HttpRequestException || ex is TaskCanceledException)
        {
            throw new IOException("读取音乐流失败：" + ex.Message, ex);
        }
        if (response.StatusCode == HttpStatusCode.Unauthorized)
        {
            response.Dispose();
            throw new UnauthorizedException();
        }
        if (response.StatusCode == HttpStatusCode.RequestedRangeNotSatisfiable && position >= _length)
        {
            response.Dispose();
            _position = _length;
            return;
        }
        if (!response.IsSuccessStatusCode)
        {
            var code = (int)response.StatusCode;
            response.Dispose();
            throw new IOException($"读取音乐流失败（HTTP {code}）");
        }
        try
        {
            _response = response;
            _responseStream = response.Content.ReadAsStreamAsync().GetAwaiter().GetResult();
            _skipRemaining = response.StatusCode == HttpStatusCode.OK && position > 0 ? position : 0;
            _position = position;
        }
        catch
        {
            response.Dispose();
            _response = null;
            _responseStream = null;
            throw;
        }
    }

    private void CloseResponse()
    {
        var stream = _responseStream;
        var response = _response;
        _responseStream = null;
        _response = null;
        _skipRemaining = 0;
        try { stream?.Dispose(); } catch { /* 忽略关闭异常 */ }
        try { response?.Dispose(); } catch { /* 忽略关闭异常 */ }
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            lock (_sync)
            {
                if (!_disposed)
                {
                    _disposed = true;
                    CloseResponse();
                }
            }
        }
        base.Dispose(disposing);
    }
}
