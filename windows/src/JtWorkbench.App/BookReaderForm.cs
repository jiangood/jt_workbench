using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Net;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Windows.Forms;
using JtWorkbench.Core;
using TheArtOfDev.HtmlRenderer.WinForms;
using VersOne.Epub;

namespace JtWorkbench.App;

internal sealed class BookReaderForm : Form
{
    private readonly JtApiClient _api;
    private readonly BookItem _bookMeta;
    private readonly BookCacheStore _cache;
    private readonly ListBox _toc;
    private readonly HtmlPanel _panel;
    private readonly Label _status;
    private readonly Button _playButton;
    private readonly Button _fontDown;
    private readonly Button _fontUp;
    private readonly Button _themeButton;
    private EpubBook? _book;
    private readonly List<EpubLocalTextContentFile> _chapters = new();
    private readonly List<string> _chapterTitles = new();
    private readonly Dictionary<string, string> _imageFiles = new(StringComparer.OrdinalIgnoreCase);
    private string _imageDir = "";
    private int _index;
    private float _fontSize = 16f;
    private bool _dark;
    private bool _loading;
    private System.Speech.Synthesis.SpeechSynthesizer? _speech;

    public bool Unauthorized { get; private set; }
    internal bool IsReadyForSmoke => _book != null && _chapters.Count > 0 && !string.IsNullOrEmpty(_panel.Text);
    internal bool HasImageTagForSmoke => _panel.Text != null && _panel.Text.IndexOf("file:///", StringComparison.OrdinalIgnoreCase) >= 0;

    public BookReaderForm(JtApiClient api, BookItem book, BookCacheStore? cache = null)
    {
        _api = api;
        _bookMeta = book;
        _cache = cache ?? BookCacheStore.CreateDefault();
        Theme.ApplyForm(this);
        Text = "阅读 - " + book.Title;
        StartPosition = FormStartPosition.CenterParent;
        Width = 1100;
        Height = 760;
        MinimumSize = new Size(820, 560);

        var sidebar = new Panel
        {
            Dock = DockStyle.Left,
            Width = 240,
            BackColor = Theme.Surface,
            Padding = new Padding(8),
        };
        sidebar.Controls.Add(new Label
        {
            Text = "目录",
            Dock = DockStyle.Top,
            Height = 30,
            Font = new Font("Microsoft YaHei UI", 10.5f, FontStyle.Bold),
            ForeColor = Theme.PrimaryDark,
        });
        _toc = new ListBox
        {
            Dock = DockStyle.Fill,
            Font = Theme.BaseFont,
            BorderStyle = BorderStyle.None,
            BackColor = Theme.Surface,
            ForeColor = Theme.Text,
            IntegralHeight = false,
        };
        _toc.SelectedIndexChanged += (_, _) => { if (!_loading && _toc.SelectedIndex >= 0) ShowChapter(_toc.SelectedIndex); };
        sidebar.Controls.Add(_toc);

        var toolbar = new FlowLayoutPanel
        {
            Dock = DockStyle.Top,
            Height = 46,
            Padding = new Padding(8, 6, 8, 2),
            BackColor = Theme.Background,
            WrapContents = false,
        };
        var prev = Theme.CreateButton("上一章");
        var next = Theme.CreateButton("下一章");
        _fontDown = Theme.CreateButton("A-");
        _fontUp = Theme.CreateButton("A+");
        _themeButton = Theme.CreateButton("深浅色");
        _playButton = Theme.CreateButton("朗读");
        prev.Click += (_, _) => { if (_index > 0) ShowChapter(_index - 1); };
        next.Click += (_, _) => { if (_index < _chapters.Count - 1) ShowChapter(_index + 1); };
        _fontDown.Click += (_, _) => { _fontSize = Math.Max(11f, _fontSize - 1f); RenderChapter(); };
        _fontUp.Click += (_, _) => { _fontSize = Math.Min(30f, _fontSize + 1f); RenderChapter(); };
        _themeButton.Click += (_, _) => { _dark = !_dark; RenderChapter(); };
        _playButton.Click += (_, _) => ToggleSpeech();
        toolbar.Controls.AddRange(new Control[] { prev, next, _fontDown, _fontUp, _themeButton, _playButton });

        _panel = new HtmlPanel
        {
            Dock = DockStyle.Fill,
            BackColor = Theme.Surface,
        };

        _status = new Label
        {
            Dock = DockStyle.Bottom,
            Height = 26,
            Padding = new Padding(12, 0, 0, 0),
            TextAlign = ContentAlignment.MiddleLeft,
            ForeColor = Theme.Muted,
        };

        var contentHost = new Panel { Dock = DockStyle.Fill, BackColor = Theme.Background };
        contentHost.Controls.Add(_panel);
        contentHost.Controls.Add(toolbar);
        Controls.Add(contentHost);
        Controls.Add(_status);
        Controls.Add(sidebar);

        Shown += async (_, _) => await OpenAsync();
        FormClosed += (_, _) =>
        {
            try { _speech?.SpeakAsyncCancelAll(); _speech?.Dispose(); } catch { }
            try { _book = null; } catch { }
        };
    }

    private async Task OpenAsync()
    {
        _loading = true;
        _status.Text = "正在打开书籍…";
        try
        {
            var epubPath = _cache.GetEpubPath(_bookMeta.Id);
            _imageDir = _cache.GetImageDir(_bookMeta.Id);
            if (!_cache.IsCached(_bookMeta.Id))
            {
                _status.Text = "正在下载全书…";
                var temp = _cache.CreateTempPath(_bookMeta.Id);
                try
                {
                    var progress = new Progress<DownloadProgress>(p =>
                    {
                        if (IsDisposed || !_loading) return;
                        _status.Text = p.Percent is { } pct
                            ? $"正在下载全书… {Math.Round(pct):0}%"
                            : $"正在下载全书… {BookCacheStore.FormatSize(p.BytesReceived)}";
                    });
                    var downloaded = await _api.DownloadBookToFileAsync(_bookMeta.Id, temp, progress);
                    _cache.Commit(_bookMeta.Id, temp, downloaded.Version);
                }
                catch
                {
                    try { if (File.Exists(temp)) File.Delete(temp); } catch { }
                    throw;
                }
            }
            Directory.CreateDirectory(_imageDir);
            var book = await Task.Run(() => EpubReader.ReadBook(epubPath));
            _book = book;
            _chapters.Clear();
            _chapters.AddRange(book.ReadingOrder.OfType<EpubLocalTextContentFile>());
            var navTitles = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            CollectNavigation(book.Navigation, navTitles);
            _chapterTitles.Clear();
            for (var i = 0; i < _chapters.Count; i++)
            {
                var path = _chapters[i].FilePath ?? _chapters[i].Key ?? "";
                if (!navTitles.TryGetValue(path, out var title)) title = "第 " + (i + 1) + " 章";
                _chapterTitles.Add(title);
            }
            PrepareImages(book);
            _toc.BeginUpdate();
            _toc.Items.Clear();
            foreach (var title in _chapterTitles) _toc.Items.Add(title);
            _toc.EndUpdate();
            if (_chapters.Count == 0)
            {
                _status.Text = "这本书没有可读章节";
                return;
            }
            var startChapter = _bookMeta.Progress > 0
                ? (int)Math.Floor((_bookMeta.Progress / 100.0) * (_chapters.Count - 1))
                : 0;
            startChapter = Math.Max(0, Math.Min(_chapters.Count - 1, startChapter));
            _loading = false;
            ShowChapter(startChapter, selectToc: true);
            _ = _api.MarkBookReadingAsync(_bookMeta.Id);
        }
        catch (UnauthorizedException)
        {
            Unauthorized = true;
            Close();
        }
        catch (Exception ex)
        {
            _loading = false;
            _status.Text = "打开失败：" + ex.Message;
            MessageBox.Show(this, "打开书籍失败：" + ex.Message, "个人工作台", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }
    }

    private static void CollectNavigation(IEnumerable<EpubNavigationItem>? items, Dictionary<string, string> map)
    {
        if (items == null) return;
        foreach (var item in items)
        {
            var path = item.Link?.ContentFilePath;
            if (!string.IsNullOrWhiteSpace(path) && !map.ContainsKey(path!)) map[path!] = item.Title ?? "";
            CollectNavigation(item.NestedItems, map);
        }
    }

    private void PrepareImages(EpubBook book)
    {
        _imageFiles.Clear();
        foreach (var image in book.Content.Images.Local)
        {
            if (image is not EpubLocalByteContentFile local || local.Content == null) continue;
            var key = (local.FilePath ?? local.Key ?? "").Replace('\\', '/');
            if (string.IsNullOrWhiteSpace(key)) continue;
            var safe = key.Replace("..", "_").Replace(':', '_').TrimStart('/');
            var target = Path.Combine(_imageDir, safe);
            try
            {
                Directory.CreateDirectory(Path.GetDirectoryName(target)!);
                File.WriteAllBytes(target, local.Content);
                _imageFiles[key.TrimStart('/')] = target;
                _imageFiles[Path.GetFileName(key)] = target;
            }
            catch { }
        }
    }

    private void ShowChapter(int index, bool selectToc = false)
    {
        if (_book == null || index < 0 || index >= _chapters.Count) return;
        _index = index;
        try { _speech?.SpeakAsyncCancelAll(); } catch { }
        if (selectToc && _toc.SelectedIndex != index)
        {
            _loading = true;
            _toc.SelectedIndex = index;
            _loading = false;
        }
        RenderChapter();
        var pct = _chapters.Count > 0 ? (int)Math.Round((_index + 1) * 100.0 / _chapters.Count) : 0;
        _status.Text = $"{_chapterTitles[_index]} · {_index + 1}/{_chapters.Count} 章 · {pct}%";
        _ = _api.SaveBookProgressAsync(_bookMeta.Id, Math.Min(100, pct));
    }

    private void RenderChapter()
    {
        var chapter = _chapters[_index];
        var raw = chapter.Content ?? "";
        var html = BuildChapterHtml(raw, chapter.FilePath ?? "");
        var bg = _dark ? "#121512" : "#FFFDF8";
        var fg = _dark ? "#E3E5E0" : "#1E2420";
        var css = $"body{{font-family:'Microsoft YaHei',sans-serif;font-size:{_fontSize}px;line-height:1.8;padding:26px;color:{fg};background:{bg};margin:0}}" +
                  "img{max-width:100%;height:auto} h1,h2,h3{line-height:1.4}" +
                  "blockquote{border-left:4px solid #2f6b4f;margin-left:0;padding-left:12px;color:#6b746d}" +
                  "table{border-collapse:collapse} td,th{border:1px solid #d8d5cb;padding:4px 8px}";
        if (_book != null)
        {
            var bookCss = string.Join("\n", _book.Content.Css.Local
                .Select(c => c.Content ?? "").Where(s => !string.IsNullOrWhiteSpace(s)));
            if (!string.IsNullOrWhiteSpace(bookCss)) css += "\n" + bookCss;
        }
        var styleTag = "<style>" + css + "</style>";
        var headIdx = html.IndexOf("<head", StringComparison.OrdinalIgnoreCase);
        if (headIdx >= 0)
        {
            var close = html.IndexOf('>', headIdx);
            if (close >= 0) html = html.Insert(close + 1, styleTag);
            else html = styleTag + html;
        }
        else
        {
            html = "<html><head>" + styleTag + "</head><body>" + html + "</body></html>";
        }
        _panel.Text = html;
    }

    private static readonly Regex ImgSrcRegex = new("<img\\b[^>]*\\bsrc\\s*=\\s*[\"']([^\"']+)[\"'][^>]*>", RegexOptions.IgnoreCase | RegexOptions.Compiled);

    private string BuildChapterHtml(string raw, string chapterPath)
    {
        var baseDir = chapterPath.Replace('\\', '/').TrimStart('/');
        var slash = baseDir.LastIndexOf('/');
        if (slash >= 0) baseDir = baseDir.Substring(0, slash + 1);
        else baseDir = "";
        return ImgSrcRegex.Replace(raw, match =>
        {
            var src = match.Groups[1].Value;
            if (src.StartsWith("http://", StringComparison.OrdinalIgnoreCase) ||
                src.StartsWith("https://", StringComparison.OrdinalIgnoreCase) ||
                src.StartsWith("data:", StringComparison.OrdinalIgnoreCase)) return match.Value;
            var decoded = Uri.UnescapeDataString(src.Split('#')[0]);
            var candidates = new[]
            {
                (baseDir + decoded).TrimStart('/'),
                decoded.TrimStart('/'),
                Path.GetFileName(decoded),
            };
            foreach (var candidate in candidates)
            {
                if (_imageFiles.TryGetValue(candidate.Replace('\\', '/'), out var local) && File.Exists(local))
                {
                    var uri = new Uri(local).AbsoluteUri;
                    return match.Value.Substring(0, match.Groups[1].Index - match.Index) + uri +
                           match.Value.Substring(match.Groups[1].Index - match.Index + match.Groups[1].Length);
                }
            }
            return match.Value;
        });
    }

    private void ToggleSpeech()
    {
        try
        {
            var speaking = _speech != null && _speech.State == System.Speech.Synthesis.SynthesizerState.Speaking;
            if (speaking)
            {
                _speech?.SpeakAsyncCancelAll();
                _playButton.Text = "朗读";
                return;
            }
            if (_index < 0 || _index >= _chapters.Count) return;
            _speech ??= new System.Speech.Synthesis.SpeechSynthesizer();
            var plain = Regex.Replace(_chapters[_index].Content ?? "", "<[^>]+>", " ");
            plain = WebUtility.HtmlDecode(Regex.Replace(plain, "\\s+", " ")).Trim();
            if (string.IsNullOrWhiteSpace(plain)) return;
            _speech.SpeakAsyncCancelAll();
            _speech.SpeakAsync(plain);
            _playButton.Text = "停止";
        }
        catch (Exception ex)
        {
            MessageBox.Show(this, "朗读失败：" + ex.Message, "个人工作台", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }
    }
}
