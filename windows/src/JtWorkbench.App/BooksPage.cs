using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using JtWorkbench.Core;

namespace JtWorkbench.App;

internal sealed class BooksPage : UserControl
{
    private readonly JtApiClient _api;
    private readonly Action _onUnauthorized;
    private readonly BookCacheStore _cache;
    private readonly TextBox _search;
    private readonly ListView _list;
    private readonly Label _status;
    private readonly Button _readButton;
    private readonly Button _downloadCacheButton;
    private readonly Button _deleteCacheButton;
    private readonly ImageList _coverImages = new() { ImageSize = new Size(44, 60), ColorDepth = ColorDepth.Depth32Bit };
    private CancellationTokenSource? _coverCts;
    private List<BookItem> _books = new();
    private bool _downloadingCache;

    public BooksPage(JtApiClient api, Action onUnauthorized, BookCacheStore? cache = null)
    {
        _api = api;
        _onUnauthorized = onUnauthorized;
        _cache = cache ?? BookCacheStore.CreateDefault();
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
        _search.Width = 240;
        _search.KeyDown += async (_, e) => { if (e.KeyCode == Keys.Enter) { e.SuppressKeyPress = true; await LoadAsync(); } };
        var searchButton = Theme.CreateButton("搜索");
        searchButton.Click += async (_, _) => await LoadAsync();
        var upload = Theme.CreateButton("上传 EPUB", true);
        upload.Click += async (_, _) => await UploadAsync();
        _readButton = Theme.CreateButton("阅读");
        _readButton.Click += (_, _) => OpenSelected();
        _downloadCacheButton = Theme.CreateButton("下载缓存");
        _downloadCacheButton.Click += async (_, _) => await DownloadCacheAsync();
        _deleteCacheButton = Theme.CreateButton("删除缓存");
        _deleteCacheButton.Click += (_, _) => DeleteCache();
        var refresh = Theme.CreateButton("刷新");
        refresh.Click += async (_, _) => await LoadAsync();
        toolbar.Controls.AddRange(new Control[]
        {
            _search, searchButton, upload, _readButton, _downloadCacheButton, _deleteCacheButton, refresh,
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
        _list.SmallImageList = _coverImages;
        _list.Columns.Add("书名", 280);
        _list.Columns.Add("作者", 130);
        _list.Columns.Add("状态", 64);
        _list.Columns.Add("进度", 64);
        _list.Columns.Add("本地缓存", 140);
        _list.Columns.Add("分类", 100);
        _list.Columns.Add("文件名", 180);
        _list.DoubleClick += (_, _) => OpenSelected();
        _list.SelectedIndexChanged += (_, _) => UpdateActionButtons();

        Controls.Add(_list);
        Controls.Add(_status);
        Controls.Add(toolbar);
        Load += async (_, _) => await LoadAsync();
    }

    internal int ItemCountForSmoke => _books.Count;
    internal int CoverCountForSmoke => _coverImages.Images.Count;
    internal bool HasDownloadedCacheForSmoke(string bookId) => _cache.IsCached(bookId);
    private BookItem? SelectedBook =>
        _list.SelectedItems.Count > 0 ? _list.SelectedItems[0].Tag as BookItem : null;

    private async Task LoadAsync()
    {
        _status.Text = "加载中…";
        try
        {
            _books = await _api.GetBooksAsync(string.IsNullOrWhiteSpace(_search.Text) ? null : _search.Text);
            _list.BeginUpdate();
            _list.Items.Clear();
            foreach (var book in _books)
            {
                var row = new ListViewItem(book.Title) { Tag = book };
                row.SubItems.Add(book.Author ?? "");
                row.SubItems.Add(book.Status switch { "reading" => "在读", "read" => "已读", _ => "未读" });
                row.SubItems.Add(book.Progress + "%");
                row.SubItems.Add(CacheLabel(book));
                row.SubItems.Add(book.Category ?? "");
                row.SubItems.Add(book.Filename ?? "");
                _list.Items.Add(row);
            }
            _list.EndUpdate();
            var cachedCount = _books.Count(b => _cache.IsCached(b.Id));
            _status.Text = $"共 {_books.Count} 本书 · 已缓存 {cachedCount} 本";
            UpdateActionButtons();
            _ = LoadCoversAsync(_books);
        }
        catch (Exception ex) { HandleError(ex); }
    }

    private string CacheLabel(BookItem book)
    {
        var entry = _cache.GetCached(book.Id);
        if (entry == null) return "未缓存";
        var size = BookCacheStore.FormatSize(entry.Size);
        return BookCacheStore.IsStale(entry, book.Version) ? $"有更新 · {size}" : $"已缓存 · {size}";
    }

    private void RefreshCacheView()
    {
        foreach (ListViewItem item in _list.Items)
        {
            if (item.Tag is BookItem book && item.SubItems.Count > 4)
            {
                item.SubItems[4].Text = CacheLabel(book);
            }
        }
        UpdateActionButtons();
    }

    private void UpdateActionButtons()
    {
        var selected = SelectedBook;
        _readButton.Enabled = selected != null;
        var cached = selected != null && _cache.IsCached(selected.Id);
        var entry = cached ? _cache.GetCached(selected!.Id) : null;
        var stale = BookCacheStore.IsStale(entry, selected?.Version);
        _downloadCacheButton.Enabled = selected != null && !_downloadingCache;
        _downloadCacheButton.Text = _downloadingCache ? "缓存中…" : (cached && stale ? "更新缓存" : "下载缓存");
        _deleteCacheButton.Enabled = selected != null && cached && !_downloadingCache;
    }

    private async Task DownloadCacheAsync()
    {
        var book = SelectedBook;
        if (book == null || _downloadingCache) return;
        _downloadingCache = true;
        UpdateActionButtons();
        var temp = _cache.CreateTempPath(book.Id);
        _status.Text = $"正在下载《{book.Title}》…";
        var progress = new Progress<DownloadProgress>(p =>
        {
            if (IsDisposed || !_downloadingCache) return;
            _status.Text = p.Percent is { } pct
                ? $"正在下载《{book.Title}》 {Math.Round(pct):0}%（{BookCacheStore.FormatSize(p.BytesReceived)} / {(p.TotalBytes is { } total ? BookCacheStore.FormatSize(total) : "?")}）"
                : $"正在下载《{book.Title}》 {BookCacheStore.FormatSize(p.BytesReceived)}";
        });
        try
        {
            var downloaded = await _api.DownloadBookToFileAsync(book.Id, temp, progress);
            var entry = _cache.Commit(book.Id, temp, downloaded.Version);
            RefreshCacheView();
            _status.Text = $"已缓存《{book.Title}》 {BookCacheStore.FormatSize(entry.Size)}";
        }
        catch (Exception ex)
        {
            try { if (File.Exists(temp)) File.Delete(temp); } catch { }
            HandleError(ex);
        }
        finally
        {
            _downloadingCache = false;
            if (!IsDisposed) UpdateActionButtons();
        }
    }

    private void DeleteCache()
    {
        var book = SelectedBook;
        if (book == null || _downloadingCache || !_cache.IsCached(book.Id)) return;
        if (MessageBox.Show(this, $"确定删除《{book.Title}》的本地缓存吗？删除后需要联网才能阅读。",
                "个人工作台", MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes)
        {
            return;
        }
        _cache.Remove(book.Id);
        RefreshCacheView();
        _status.Text = $"已删除《{book.Title}》的本地缓存";
    }

    private async Task LoadCoversAsync(List<BookItem> books)
    {
        _coverCts?.Cancel();
        _coverCts = new CancellationTokenSource();
        var token = _coverCts.Token;
        _coverImages.Images.Clear();
        _list.Invalidate();
        var items = new Dictionary<string, ListViewItem>();
        foreach (ListViewItem item in _list.Items)
        {
            if (item.Tag is BookItem b) items[b.Id] = item;
        }
        foreach (var book in books)
        {
            if (token.IsCancellationRequested || IsDisposed) return;
            if (string.IsNullOrWhiteSpace(book.CoverUrl)) continue;
            try
            {
                var bytes = await _api.GetCoverBytesAsync(book.CoverUrl, token);
                if (bytes.Length == 0 || token.IsCancellationRequested || IsDisposed) continue;
                using var stream = new MemoryStream(bytes);
                using var source = Image.FromStream(stream);
                var thumb = new Bitmap(44, 60);
                using (var g = Graphics.FromImage(thumb))
                {
                    g.Clear(Color.FromArgb(0xEA, 0xE8, 0xDF));
                    var scale = Math.Max(44f / source.Width, 60f / source.Height);
                    var w = (int)Math.Round(source.Width * scale);
                    var h = (int)Math.Round(source.Height * scale);
                    g.DrawImage(source, (44 - w) / 2, (60 - h) / 2, w, h);
                }
                if (token.IsCancellationRequested || IsDisposed) { thumb.Dispose(); return; }
                var index = _coverImages.Images.Count;
                _coverImages.Images.Add(thumb);
                if (items.TryGetValue(book.Id, out var item)) item.ImageIndex = index;
                _list.Invalidate();
            }
            catch (UnauthorizedException)
            {
                _onUnauthorized();
                return;
            }
            catch
            {
                /* 单张封面失败不影响书架 */
            }
        }
    }

    private async Task UploadAsync()
    {
        using var dialog = new OpenFileDialog
        {
            Title = "选择 EPUB 文件",
            Filter = "EPUB 电子书 (*.epub)|*.epub",
            CheckFileExists = true,
        };
        if (dialog.ShowDialog(this) != DialogResult.OK) return;
        var path = dialog.FileName;
        _status.Text = "上传中…";
        Enabled = false;
        try
        {
            var bytes = await Task.Run(() => File.ReadAllBytes(path));
            await _api.UploadBookAsync(Path.GetFileName(path), bytes);
            await LoadAsync();
            MessageBox.Show(this, "上传成功", "个人工作台", MessageBoxButtons.OK, MessageBoxIcon.Information);
        }
        catch (Exception ex) { HandleError(ex); }
        finally { Enabled = true; }
    }

    private void OpenSelected()
    {
        var book = SelectedBook;
        if (book == null) return;
        using var reader = new BookReaderForm(_api, book, _cache);
        reader.ShowDialog(this);
        if (reader.Unauthorized) _onUnauthorized();
        else _ = LoadAsync();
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
}
