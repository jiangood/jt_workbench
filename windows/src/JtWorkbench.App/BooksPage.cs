using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Diagnostics;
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
    private readonly SearchBox _search;
    private readonly Button _uploadButton;
    private readonly Button _moreButton;
    private readonly ContextMenuStrip _moreMenu;
    private readonly ToolStripMenuItem _moreRead;
    private readonly ToolStripMenuItem _moreDownloadCache;
    private readonly ToolStripMenuItem _moreDeleteCache;
    private readonly ToolStripMenuItem _moreRefresh;
    private readonly ThemedListView _list;
    private readonly StateOverlay _overlay;
    private readonly Label _status;
    private readonly Label _hint;
    private readonly ContextMenuStrip _menu;
    private readonly ToolStripMenuItem _menuRead;
    private readonly ToolStripMenuItem _menuDownload;
    private readonly ToolStripMenuItem _menuDeleteCache;
    private readonly ImageList _coverImages = new() { ImageSize = new Size(44, 60), ColorDepth = ColorDepth.Depth32Bit };
    private readonly Dictionary<string, int> _coverIndexByBookId = new();
    private CancellationTokenSource? _coverCts;
    private readonly System.Windows.Forms.Timer _searchDebounce;
    private readonly System.Windows.Forms.Timer _statusTimer;
    private List<BookItem> _books = new();
    private bool _downloadingCache;
    private bool _loading;
    private bool _reloadRequested;
    private string _defaultStatus = "";

    public BooksPage(JtApiClient api, Action onUnauthorized, BookCacheStore? cache = null)
    {
        _api = api;
        _onUnauthorized = onUnauthorized;
        _cache = cache ?? BookCacheStore.CreateDefault();
        BackColor = Theme.Background;

        // ---- 顶部操作栏 ----
        var topBar = new Panel { Dock = DockStyle.Top, Height = 44, BackColor = Theme.Background };
        _search = new SearchBox("搜索书名或作者")
        {
            Location = new Point(0, 2),
            Size = new Size(290, 36),
            Anchor = AnchorStyles.Top | AnchorStyles.Left,
        };
        _searchDebounce = new System.Windows.Forms.Timer { Interval = 300 };
        _search.SearchRequested += async (_, _) =>
        {
            _searchDebounce.Stop();
            await LoadAsync();
        };
        _searchDebounce.Tick += async (_, _) =>
        {
            _searchDebounce.Stop();
            await LoadAsync();
        };
        _search.InputTextChanged += (_, _) =>
        {
            _searchDebounce.Stop();
            _searchDebounce.Start();
        };

        _uploadButton = Theme.CreateButton("上传电子书", ButtonKind.Primary);
        _uploadButton.AutoSize = false;
        _uploadButton.Size = new Size(116, 36);
        _uploadButton.Click += async (_, _) => await UploadAsync();
        _moreButton = Theme.CreateIconButton(Icons.More, "更多操作", "更多操作：阅读、缓存管理、刷新");
        _moreButton.Size = new Size(36, 36);
        _moreMenu = Theme.CreateContextMenu();
        _moreRead = Theme.CreateMenuItem("开始阅读", Icons.Play, (_, _) => OpenSelected());
        _moreDownloadCache = Theme.CreateMenuItem("下载缓存", Icons.Download, async (_, _) => await DownloadCacheAsync());
        _moreDeleteCache = Theme.CreateMenuItem("删除本地缓存", Icons.Delete, (_, _) => DeleteCache());
        _moreDeleteCache.ForeColor = Theme.Danger;
        _moreRefresh = Theme.CreateMenuItem("刷新", Icons.Refresh, async (_, _) => await LoadAsync());
        _moreRefresh.ShortcutKeyDisplayString = "F5";
        _moreMenu.Items.AddRange(new ToolStripItem[]
        {
            _moreRead, _moreDownloadCache, _moreDeleteCache, new ToolStripSeparator(), _moreRefresh,
        });
        _moreMenu.Opening += (_, _) => UpdateMoreMenuVisibility();
        _moreButton.Click += (_, _) =>
        {
            UpdateMoreMenuVisibility();
            _moreMenu.Show(_moreButton, new Point(0, _moreButton.Height));
        };
        topBar.Controls.AddRange(new Control[] { _search, _uploadButton, _moreButton });
        topBar.Resize += (_, _) => LayoutTopBar(topBar);
        topBar.Layout += (_, _) => LayoutTopBar(topBar);

        // ---- 右键菜单 ----
        _menu = Theme.CreateContextMenu();
        _menuRead = Theme.CreateMenuItem("开始阅读", Icons.Play, (_, _) => OpenSelected());
        _menuDownload = Theme.CreateMenuItem("下载缓存", Icons.Download, async (_, _) => await DownloadCacheAsync());
        _menuDeleteCache = Theme.CreateMenuItem("删除本地缓存", Icons.Delete, (_, _) => DeleteCache());
        _menuDeleteCache.ForeColor = Theme.Danger;
        _menu.Items.AddRange(new ToolStripItem[] { _menuRead, _menuDownload, new ToolStripSeparator(), _menuDeleteCache });
        _menu.Opening += (_, e) =>
        {
            UpdateActionButtons();
            if (SelectedBook == null) e.Cancel = true;
        };

        // ---- 列表卡片 ----
        var card = new CardPanel { Dock = DockStyle.Fill, Padding = new Padding(8), CornerRadius = 12 };
        _list = new ThemedListView
        {
            Dock = DockStyle.Fill,
            RowHeight = 84,
            ContextMenuStrip = _menu,
            AccessibleName = "书籍列表",
        };
        _list.PaintRow += PaintBookRow;
        _list.DoubleClick += (_, _) => OpenSelected();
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
            if (!string.IsNullOrWhiteSpace(_search.Text))
            {
                _searchDebounce.Stop();
                _search.Text = "";
                _searchDebounce.Stop();
                await LoadAsync();
            }
            else
            {
                await UploadAsync();
            }
        };
        card.Controls.Add(_list);
        card.Controls.Add(_overlay);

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
            Width = 236,
            ForeColor = Theme.Subtle,
            Font = Theme.SmallFont,
            TextAlign = ContentAlignment.MiddleRight,
            Text = "Enter 阅读 · 右键缓存管理",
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

        Controls.Add(card);
        Controls.Add(statusBar);
        Controls.Add(topBar);

        Load += async (_, _) => await LoadAsync();
    }

    internal int ItemCountForSmoke => _books.Count;
    internal int CoverCountForSmoke => _coverImages.Images.Count;
    internal bool HasDownloadedCacheForSmoke(string bookId) => _cache.IsCached(bookId);

    private BookItem? SelectedBook =>
        _list.SelectedItems.Count > 0 ? _list.SelectedItems[0].Tag as BookItem : null;

    private void LayoutTopBar(Panel topBar)
    {
        const int y = 4;
        const int uploadW = 116;
        const int icon = 36;
        const int gap = 8;
        var uploadX = Math.Max(0, topBar.Width - uploadW);
        var moreX = Math.Max(0, uploadX - gap - icon);
        _uploadButton.SetBounds(uploadX, y, uploadW, icon);
        _moreButton.SetBounds(moreX, y, icon, icon);
        _search.SetBounds(0, y, Math.Min(300, Math.Max(140, moreX - 16)), icon);
    }

    private async Task LoadAsync()
    {
        if (_loading)
        {
            _reloadRequested = true;
            return;
        }
        _loading = true;
        _defaultStatus = "加载中…";
        _status.ForeColor = Theme.Muted;
        _status.Text = "加载中…";
        if (_books.Count == 0) _overlay.ShowLoading("正在加载书籍…");
        try
        {
            var keyword = string.IsNullOrWhiteSpace(_search.Text) ? null : _search.Text.Trim();
            _books = await _api.GetBooksAsync(keyword);
            var selectedId = SelectedBook?.Id;
            _list.BeginUpdate();
            _list.Items.Clear();
            foreach (var book in _books)
            {
                var row = new ListViewItem(string.IsNullOrWhiteSpace(book.Title) ? "无标题书籍" : book.Title)
                {
                    Tag = book,
                    ImageIndex = 0,
                };
                _list.Items.Add(row);
            }
            _list.EndUpdate();
            if (selectedId != null)
            {
                foreach (ListViewItem item in _list.Items)
                {
                    if (item.Tag is BookItem b && b.Id == selectedId)
                    {
                        item.Selected = true;
                        item.EnsureVisible();
                        break;
                    }
                }
            }
            UpdateActionButtons();
            var cachedCount = _books.Count(b => _cache.IsCached(b.Id));
            _defaultStatus = _books.Count == 0
                ? "共 0 本书"
                : $"共 {_books.Count} 本书 · 已缓存 {cachedCount} 本";
            _status.ForeColor = Theme.Muted;
            _status.Text = _defaultStatus;
            if (_books.Count == 0)
            {
                if (!string.IsNullOrWhiteSpace(_search.Text))
                    _overlay.ShowEmpty(Icons.Search, "没有找到匹配的书籍", "换个关键词试试", "清空搜索");
                else
                    _overlay.ShowEmpty(Icons.Library, "书架还是空的", "上传 EPUB / PDF 电子书，开始离线阅读与整本缓存", "上传电子书");
                _overlay.BringToFront();
            }
            else
            {
                _overlay.HideState();
                _ = LoadCoversAsync(_books);
            }
        }
        catch (UnauthorizedException)
        {
            _onUnauthorized();
        }
        catch (Exception ex)
        {
            _defaultStatus = "";
            if (_books.Count == 0) _overlay.ShowError(ex.Message);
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

    private string CacheLabel(BookItem book)
    {
        var entry = _cache.GetCached(book.Id);
        if (entry == null) return "未缓存";
        var size = BookCacheStore.FormatSize(entry.Size);
        return BookCacheStore.IsStale(entry, book.Version) ? $"有更新 · {size}" : $"已缓存 · {size}";
    }

    private void RefreshCacheView()
    {
        _list.Invalidate();
        UpdateActionButtons();
        var cachedCount = _books.Count(b => _cache.IsCached(b.Id));
        if (_books.Count > 0)
        {
            _defaultStatus = $"共 {_books.Count} 本书 · 已缓存 {cachedCount} 本";
            _status.ForeColor = Theme.Muted;
            _status.Text = _defaultStatus;
        }
    }

    private void UpdateActionButtons()
    {
        var selected = SelectedBook;
        var hasSelection = selected != null;
        var cached = selected != null && _cache.IsCached(selected.Id);
        var entry = cached ? _cache.GetCached(selected!.Id) : null;
        var stale = BookCacheStore.IsStale(entry, selected?.Version);
        _moreButton.Enabled = !_downloadingCache;
        _moreRead.Enabled = hasSelection;
        _moreDownloadCache.Enabled = hasSelection && !_downloadingCache;
        _moreDownloadCache.Text = _downloadingCache ? "缓存中…" : (cached && stale ? "更新缓存" : "下载缓存");
        _moreDeleteCache.Enabled = hasSelection && cached && !_downloadingCache;
        _moreRefresh.Enabled = !_loading;
        _menuRead.Enabled = hasSelection;
        _menuDownload.Enabled = hasSelection && !_downloadingCache;
        _menuDownload.Text = cached && stale ? "更新缓存" : "下载缓存";
        _menuDeleteCache.Enabled = hasSelection && cached && !_downloadingCache;
    }

    private void UpdateMoreMenuVisibility()
    {
        var selected = SelectedBook;
        _moreRead.Visible = selected != null;
        _moreDownloadCache.Visible = selected != null;
        _moreDeleteCache.Visible = selected != null;
    }

    private async Task DownloadCacheAsync()
    {
        var book = SelectedBook;
        if (book == null || _downloadingCache) return;
        _downloadingCache = true;
        _statusTimer.Stop();
        UpdateActionButtons();
        var temp = _cache.CreateTempPath(book.Id);
        _status.ForeColor = Theme.Muted;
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
            var entry = _cache.Commit(book.Id, temp, downloaded.Version, book.Format);
            RefreshCacheView();
            SetStatus($"已缓存《{book.Title}》 {BookCacheStore.FormatSize(entry.Size)}", false, true);
        }
        catch (UnauthorizedException)
        {
            _onUnauthorized();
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
        SetStatus($"已删除《{book.Title}》的本地缓存", false, true);
    }

    private async Task LoadCoversAsync(List<BookItem> books)
    {
        _coverCts?.Cancel();
        _coverCts = new CancellationTokenSource();
        var token = _coverCts.Token;
        _coverImages.Images.Clear();
        _coverIndexByBookId.Clear();
        _list.Invalidate();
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
                    g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    g.DrawImage(source, (44 - w) / 2, (60 - h) / 2, w, h);
                }
                if (token.IsCancellationRequested || IsDisposed)
                {
                    thumb.Dispose();
                    return;
                }
                var index = _coverImages.Images.Count;
                _coverImages.Images.Add(thumb);
                _coverIndexByBookId[book.Id] = index;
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

    private void PaintBookRow(RowPaintEventArgs e)
    {
        if (e.Item.Tag is not BookItem book) return;
        var g = e.Graphics;
        var b = e.Bounds;
        g.SmoothingMode = SmoothingMode.AntiAlias;

        // 封面
        var coverRect = new Rectangle(b.X + 14, b.Y + 8, 44, 60);
        Theme.FillRounded(g, coverRect, 6f, Theme.SurfaceAlt);
        if (_coverIndexByBookId.TryGetValue(book.Id, out var coverIndex) && coverIndex >= 0 && coverIndex < _coverImages.Images.Count)
        {
            var cover = _coverImages.Images[coverIndex];
            if (cover != null)
            {
                g.DrawImage(cover, coverRect);
            }
        }
        else
        {
            TextRenderer.DrawText(g, Icons.Library, Theme.GlyphFont, coverRect, Theme.Subtle,
                TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.SingleLine);
        }

        var left = coverRect.Right + 16;
        var right = b.Right - 16;

        // 右侧缓存状态标签
        var cacheText = CacheLabel(book);
        var cacheEntry = _cache.GetCached(book.Id);
        var cacheColor = cacheEntry == null ? Theme.Muted : Theme.Primary;
        var cacheBack = cacheEntry == null ? Theme.SurfaceAlt : Theme.InfoSoft;
        var cacheWidth = Math.Min(190, TextRenderer.MeasureText(cacheText, Theme.SmallFont).Width + 18);
        var cacheRect = new Rectangle(right - cacheWidth, b.Y + 12, cacheWidth, 22);
        Theme.FillRounded(g, cacheRect, 7f, e.Selected ? Color.White : cacheBack);
        TextRenderer.DrawText(g, cacheText, Theme.SmallFont, cacheRect, cacheColor,
            TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.SingleLine);

        // 标题
        var title = string.IsNullOrWhiteSpace(book.Title) ? "无标题书籍" : book.Title;
        var titleRect = new Rectangle(left, b.Y + 9, Math.Max(40, cacheRect.Left - left - 8), 24);
        TextRenderer.DrawText(g, title, Theme.SectionFont, titleRect, Theme.Text,
            TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.SingleLine);

        // 作者 · 分类
        var author = string.IsNullOrWhiteSpace(book.Author) ? "未知作者" : book.Author!;
        var meta = string.IsNullOrWhiteSpace(book.Category) ? author : $"{author} · {book.Category}";
        var metaRect = new Rectangle(left, b.Y + 35, Math.Max(40, right - left), 20);
        TextRenderer.DrawText(g, meta, Theme.SmallFont, metaRect, Theme.Muted,
            TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.SingleLine);

        // 阅读状态 + 进度
        var statusText = book.Status switch { "reading" => "在读", "read" => "已读", _ => "未读" };
        var statusBack = book.Status switch { "reading" => Theme.PrimarySoft, "read" => Theme.InfoSoft, _ => Theme.SurfaceAlt };
        var statusWidth = TextRenderer.MeasureText(statusText, Theme.SmallFont).Width + 16;
        var statusRect = new Rectangle(left, b.Y + 57, statusWidth, 20);
        Theme.FillRounded(g, statusRect, 6f, e.Selected ? Color.White : statusBack);
        TextRenderer.DrawText(g, statusText, Theme.SmallFont, statusRect, book.Status == "reading" ? Theme.Primary : Theme.Muted,
            TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.SingleLine);

        var percent = Math.Max(0, Math.Min(100, book.Progress));
        var barRect = new Rectangle(statusRect.Right + 10, b.Y + 64, 90, 6);
        Theme.FillRounded(g, barRect, 3f, e.Selected ? Color.White : Theme.SurfaceAlt);
        if (percent > 0)
        {
            var fillW = Math.Max(3f, barRect.Width * percent / 100f);
            Theme.FillRounded(g, new RectangleF(barRect.X, barRect.Y, fillW, barRect.Height), 3f, Theme.Primary);
        }
        var percentRect = new Rectangle(barRect.Right + 8, b.Y + 57, 60, 20);
        TextRenderer.DrawText(g, $"{percent}%", Theme.SmallFont, percentRect, Theme.Muted,
            TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.SingleLine);
    }

    private async Task UploadAsync()
    {
        using var dialog = new OpenFileDialog
        {
            Title = "选择 EPUB / PDF 文件",
            Filter = "电子书 (*.epub;*.pdf)|*.epub;*.pdf",
            CheckFileExists = true,
        };
        if (dialog.ShowDialog(this) != DialogResult.OK) return;
        var path = dialog.FileName;
        _uploadButton.Enabled = false;
        _status.ForeColor = Theme.Muted;
        _status.Text = "正在上传…";
        try
        {
            var bytes = await Task.Run(() => File.ReadAllBytes(path));
            await _api.UploadBookAsync(Path.GetFileName(path), bytes);
            await LoadAsync();
            SetStatus($"已上传《{Path.GetFileNameWithoutExtension(path)}》", false, true);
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
            if (!IsDisposed) _uploadButton.Enabled = true;
        }
    }

    private async void OpenSelected()
    {
        var book = SelectedBook;
        if (book == null) return;
        if (book.IsPdf)
        {
            await OpenPdfAsync(book);
            return;
        }
        using var reader = new BookReaderForm(_api, book, _cache);
        reader.ShowDialog(this);
        if (reader.Unauthorized) _onUnauthorized();
        else _ = LoadAsync();
    }

    private async Task OpenPdfAsync(BookItem book)
    {
        if (_downloadingCache || IsDisposed) return;
        _downloadingCache = true;
        _statusTimer.Stop();
        UpdateActionButtons();
        var temp = _cache.CreateTempPath(book.Id);
        _status.ForeColor = Theme.Muted;
        try
        {
            if (!_cache.IsCached(book.Id))
            {
                _status.Text = $"正在下载《{book.Title}》…";
                var progress = new Progress<DownloadProgress>(p =>
                {
                    if (IsDisposed || !_downloadingCache) return;
                    _status.Text = p.Percent is { } pct
                        ? $"正在下载《{book.Title}》 {Math.Round(pct):0}%（{BookCacheStore.FormatSize(p.BytesReceived)} / {(p.TotalBytes is { } total ? BookCacheStore.FormatSize(total) : "?")}）"
                        : $"正在下载《{book.Title}》 {BookCacheStore.FormatSize(p.BytesReceived)}";
                });
                var downloaded = await _api.DownloadBookToFileAsync(book.Id, temp, progress);
                _cache.Commit(book.Id, temp, downloaded.Version, book.Format);
            }
            await _api.MarkBookReadingAsync(book.Id);
            var pdfPath = _cache.GetExistingPath(book.Id);
            if (string.IsNullOrWhiteSpace(pdfPath)) throw new InvalidDataException("PDF 缓存不存在");
            Process.Start(new ProcessStartInfo(pdfPath) { UseShellExecute = true });
            RefreshCacheView();
            SetStatus($"已用系统默认 PDF 阅读器打开《{book.Title}》", false, true);
            await LoadAsync();
        }
        catch (UnauthorizedException)
        {
            _onUnauthorized();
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

    private void SetStatus(string message, bool error = false, bool temporary = false)
    {
        if (IsDisposed) return;
        _statusTimer.Stop();
        _status.ForeColor = error ? Theme.Danger : Theme.Muted;
        _status.Text = message;
        if (temporary) _statusTimer.Start();
    }

    private void HandleError(Exception ex)
    {
        if (ex is UnauthorizedException)
        {
            _onUnauthorized();
            return;
        }
        SetStatus(ex.Message, true);
    }

    protected override bool ProcessCmdKey(ref Message msg, Keys keyData)
    {
        if (keyData == (Keys.Control | Keys.F))
        {
            _search.FocusInput();
            return true;
        }
        if (keyData == Keys.F5)
        {
            _ = LoadAsync();
            return true;
        }
        if (keyData == Keys.Enter && _list.Focused)
        {
            OpenSelected();
            return true;
        }
        return base.ProcessCmdKey(ref msg, keyData);
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            _coverCts?.Cancel();
            _coverCts?.Dispose();
            _coverImages.Dispose();
            _searchDebounce.Dispose();
            _statusTimer.Dispose();
            _menu.Dispose();
            _moreMenu.Dispose();
        }
        base.Dispose(disposing);
    }
}
