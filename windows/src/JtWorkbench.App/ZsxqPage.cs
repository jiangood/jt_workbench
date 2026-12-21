using System;
using System.Collections.Generic;
using System.Drawing;
using System.Linq;
using System.Threading.Tasks;
using System.Windows.Forms;
using JtWorkbench.Core;

namespace JtWorkbench.App;

internal sealed class ZsxqPage : UserControl
{
    private readonly JtApiClient _api;
    private readonly Action _onUnauthorized;

    private readonly TabControl _tabs;
    private readonly ThemedListView _feedList;
    private readonly ThemedListView _columnList;
    private readonly SearchBox _feedSearch;
    private readonly SearchBox _columnSearch;
    private readonly Button _feedRefresh;
    private readonly Button _columnRefresh;
    private readonly Button _feedMore;
    private readonly Label _feedStatus;
    private readonly Label _columnStatus;
    private readonly StateOverlay _feedOverlay;
    private readonly StateOverlay _columnOverlay;

    private List<ZsxqTopicItem> _feedItems = new();
    private List<ZsxqColumnItem> _columns = new();
    private int _feedPage = 1;
    private bool _feedHasMore = true;
    private bool _feedLoading;
    private bool _columnsLoading;

    public ZsxqPage(JtApiClient api, Action onUnauthorized)
    {
        _api = api;
        _onUnauthorized = onUnauthorized;
        BackColor = Theme.Background;
        Dock = DockStyle.Fill;

        _tabs = new TabControl { Dock = DockStyle.Fill, Font = Theme.BaseFont };

        // ---- 动态 tab ----
        var feedTab = new TabPage("动态") { BackColor = Theme.Background, Padding = new Padding(0) };
        var feedTop = new Panel { Dock = DockStyle.Top, Height = 44, BackColor = Theme.Background };
        _feedSearch = new SearchBox("搜索帖子内容") { Location = new Point(0, 2), Size = new Size(290, 36) };
        _feedSearch.SearchRequested += async (_, _) => await LoadFeedAsync(reset: true);
        _feedRefresh = Theme.CreateButton("刷新", ButtonKind.Secondary);
        _feedRefresh.AutoSize = false;
        _feedRefresh.Size = new Size(72, 36);
        _feedRefresh.Click += async (_, _) => await LoadFeedAsync(reset: true);
        _feedMore = Theme.CreateButton("加载更多", ButtonKind.Ghost);
        _feedMore.AutoSize = false;
        _feedMore.Size = new Size(90, 36);
        _feedMore.Click += async (_, _) => await LoadFeedAsync(reset: false);
        feedTop.Controls.AddRange(new Control[] { _feedSearch, _feedRefresh, _feedMore });
        feedTop.Resize += (_, _) => LayoutFeedTop(feedTop);

        _feedList = new ThemedListView
        {
            Dock = DockStyle.Fill,
            View = View.Details,
            FullRowSelect = true,
            MultiSelect = false,
            HideSelection = false,
            HeaderStyle = ColumnHeaderStyle.Nonclickable,
        };
        _feedList.Columns.Add("标题/内容", 520);
        _feedList.Columns.Add("作者", 120);
        _feedList.Columns.Add("时间", 160);
        _feedList.DoubleClick += async (_, _) => await OpenSelectedFeedAsync();
        _feedOverlay = new StateOverlay();
        _feedOverlay.ActionClicked += async (_, _) => await LoadFeedAsync(reset: true);
        _feedStatus = new Label { Dock = DockStyle.Bottom, Height = 26, ForeColor = Theme.Muted, Font = Theme.SmallFont, TextAlign = ContentAlignment.MiddleLeft };

        var feedCard = new CardPanel { Dock = DockStyle.Fill, Padding = new Padding(8), CornerRadius = 12 };
        feedCard.Controls.Add(_feedList);
        feedCard.Controls.Add(_feedOverlay);
        feedCard.Controls.Add(_feedStatus);

        var feedHost = new Panel { Dock = DockStyle.Fill, Padding = new Padding(0, 10, 0, 0) };
        feedHost.Controls.Add(feedCard);
        feedTab.Controls.Add(feedHost);
        feedTab.Controls.Add(feedTop);

        // ---- 专栏 tab ----
        var colTab = new TabPage("专栏") { BackColor = Theme.Background, Padding = new Padding(0) };
        var colTop = new Panel { Dock = DockStyle.Top, Height = 44, BackColor = Theme.Background };
        _columnSearch = new SearchBox("搜索专栏名称 / 简介") { Location = new Point(0, 2), Size = new Size(290, 36) };
        _columnSearch.InputTextChanged += (_, _) => ApplyColumnFilter();
        _columnSearch.SearchRequested += (_, _) => ApplyColumnFilter();
        _columnRefresh = Theme.CreateButton("刷新", ButtonKind.Secondary);
        _columnRefresh.AutoSize = false;
        _columnRefresh.Size = new Size(72, 36);
        _columnRefresh.Click += async (_, _) => await LoadColumnsAsync();
        colTop.Controls.AddRange(new Control[] { _columnSearch, _columnRefresh });
        colTop.Resize += (_, _) => LayoutColumnTop(colTop);

        _columnList = new ThemedListView
        {
            Dock = DockStyle.Fill,
            View = View.Details,
            FullRowSelect = true,
            MultiSelect = false,
            HideSelection = false,
            HeaderStyle = ColumnHeaderStyle.Nonclickable,
        };
        _columnList.Columns.Add("专栏", 360);
        _columnList.Columns.Add("简介", 420);
        _columnList.Columns.Add("篇数", 80);
        _columnList.DoubleClick += (_, _) => OpenSelectedColumn();
        _columnOverlay = new StateOverlay();
        _columnOverlay.ActionClicked += async (_, _) => await LoadColumnsAsync();
        _columnStatus = new Label { Dock = DockStyle.Bottom, Height = 26, ForeColor = Theme.Muted, Font = Theme.SmallFont, TextAlign = ContentAlignment.MiddleLeft };

        var colCard = new CardPanel { Dock = DockStyle.Fill, Padding = new Padding(8), CornerRadius = 12 };
        colCard.Controls.Add(_columnList);
        colCard.Controls.Add(_columnOverlay);
        colCard.Controls.Add(_columnStatus);

        var colHost = new Panel { Dock = DockStyle.Fill, Padding = new Padding(0, 10, 0, 0) };
        colHost.Controls.Add(colCard);
        colTab.Controls.Add(colHost);
        colTab.Controls.Add(colTop);

        _tabs.TabPages.Add(feedTab);
        _tabs.TabPages.Add(colTab);
        Controls.Add(_tabs);

        _ = LoadFeedAsync(reset: true);
        _ = LoadColumnsAsync();
    }

    private void LayoutFeedTop(Panel top)
    {
        _feedRefresh.Location = new Point(top.ClientSize.Width - _feedRefresh.Width, 2);
        _feedMore.Location = new Point(_feedRefresh.Left - _feedMore.Width - 8, 2);
        var searchWidth = Math.Max(180, _feedMore.Left - 8);
        _feedSearch.Size = new Size(searchWidth, 36);
    }

    private void LayoutColumnTop(Panel top)
    {
        _columnRefresh.Location = new Point(top.ClientSize.Width - _columnRefresh.Width, 2);
        var searchWidth = Math.Max(180, _columnRefresh.Left - 8);
        _columnSearch.Size = new Size(searchWidth, 36);
    }

    private static string FeedTitle(ZsxqTopicItem item)
    {
        if (!string.IsNullOrWhiteSpace(item.ArticleTitle)) return item.ArticleTitle!;
        var d = (item.Digest ?? "").Replace("\r", " ").Replace("\n", " ").Trim();
        return d.Length > 80 ? d.Substring(0, 80) + "..." : d;
    }

    private static string FormatTime(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return "";
        if (DateTime.TryParse(raw, out var dt)) return dt.ToString("yyyy-MM-dd HH:mm");
        return raw!.Length > 16 ? raw.Substring(0, 16).Replace('T', ' ') : raw;
    }

    private async Task LoadFeedAsync(bool reset)
    {
        if (_feedLoading) return;
        _feedLoading = true;
        if (reset) { _feedPage = 1; _feedHasMore = true; }
        SetFeedStatus(reset ? "加载中..." : "加载更多...");
        try
        {
            var page = reset ? 1 : _feedPage + 1;
            var list = await _api.GetZsxqTopicsAsync(page: page, size: 20, keyword: _feedSearch.Text);
            _feedItems = reset ? list : _feedItems.Concat(list).ToList();
            _feedPage = page;
            _feedHasMore = list.Count >= 20;
            RenderFeed();
            _feedOverlay.HideState();
            SetFeedStatus($"共 {_feedItems.Count} 条" + (_feedHasMore ? "，可继续加载" : ""));
        }
        catch (UnauthorizedException) { _onUnauthorized(); }
        catch (Exception ex)
        {
            if (_feedItems.Count == 0) _feedOverlay.ShowError("加载失败");
            else MessageBox.Show(this, ex.Message, "知识星球", MessageBoxButtons.OK, MessageBoxIcon.Error);
            SetFeedStatus("加载失败：" + ex.Message);
        }
        finally { _feedLoading = false; }
    }

    private void RenderFeed()
    {
        _feedList.BeginUpdate();
        _feedList.Items.Clear();
        foreach (var item in _feedItems)
        {
            var lvi = new ListViewItem(FeedTitle(item)) { Tag = item };
            lvi.SubItems.Add(item.Author ?? "");
            lvi.SubItems.Add(FormatTime(item.SourceCreateTime));
            _feedList.Items.Add(lvi);
        }
        _feedList.EndUpdate();
    }

    private async Task OpenSelectedFeedAsync()
    {
        if (_feedList.SelectedItems.Count == 0) return;
        var item = _feedList.SelectedItems[0].Tag as ZsxqTopicItem;
        if (item == null) return;
        try
        {
            var detail = await _api.GetZsxqTopicInfoAsync(item.Id) ?? item;
            using (var form = new ZsxqReaderForm(detail))
            {
                form.ShowDialog(FindForm());
            }
        }
        catch (UnauthorizedException) { _onUnauthorized(); }
        catch (Exception ex)
        {
            MessageBox.Show(this, ex.Message, "知识星球", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }

    private async Task LoadColumnsAsync()
    {
        if (_columnsLoading) return;
        _columnsLoading = true;
        SetColumnStatus("加载中...");
        try
        {
            _columns = await _api.GetZsxqColumnsAsync();
            ApplyColumnFilter();
            _columnOverlay.HideState();
            SetColumnStatus($"共 {_columns.Count} 个专栏");
        }
        catch (UnauthorizedException) { _onUnauthorized(); }
        catch (Exception ex)
        {
            if (_columns.Count == 0) _columnOverlay.ShowError("加载失败");
            else MessageBox.Show(this, ex.Message, "知识星球", MessageBoxButtons.OK, MessageBoxIcon.Error);
            SetColumnStatus("加载失败：" + ex.Message);
        }
        finally { _columnsLoading = false; }
    }

    private void ApplyColumnFilter()
    {
        var kw = (_columnSearch.Text ?? "").Trim();
        var list = _columns;
        if (kw.Length > 0)
        {
            list = list.Where(c =>
                (c.Name ?? "").IndexOf(kw, StringComparison.OrdinalIgnoreCase) >= 0 ||
                (c.Description ?? "").IndexOf(kw, StringComparison.OrdinalIgnoreCase) >= 0).ToList();
        }
        _columnList.BeginUpdate();
        _columnList.Items.Clear();
        foreach (var col in list)
        {
            var lvi = new ListViewItem(col.Name) { Tag = col };
            lvi.SubItems.Add(col.Description ?? "");
            lvi.SubItems.Add(col.TopicsCount.ToString());
            _columnList.Items.Add(lvi);
        }
        _columnList.EndUpdate();
        SetColumnStatus(kw.Length > 0 ? $"共 {_columns.Count} 个专栏 · 筛选 {list.Count} 个" : $"共 {_columns.Count} 个专栏");
    }

    private void OpenSelectedColumn()
    {
        if (_columnList.SelectedItems.Count == 0) return;
        var col = _columnList.SelectedItems[0].Tag as ZsxqColumnItem;
        if (col == null || string.IsNullOrWhiteSpace(col.ColumnId)) return;
        try
        {
            using (var form = new ZsxqColumnForm(_api, _onUnauthorized, col))
            {
                form.ShowDialog(FindForm());
            }
        }
        catch (UnauthorizedException) { _onUnauthorized(); }
        catch (Exception ex)
        {
            MessageBox.Show(this, ex.Message, "知识星球", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }

    private void SetFeedStatus(string text) => _feedStatus.Text = text ?? "";
    private void SetColumnStatus(string text) => _columnStatus.Text = text ?? "";
}
