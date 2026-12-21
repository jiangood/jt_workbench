using System;
using System.Collections.Generic;
using System.Drawing;
using System.Linq;
using System.Threading.Tasks;
using System.Windows.Forms;
using JtWorkbench.Core;

namespace JtWorkbench.App;

internal sealed class ZsxqColumnForm : Form
{
    private readonly JtApiClient _api;
    private readonly Action _onUnauthorized;
    private readonly ZsxqColumnItem _column;
    private readonly ThemedListView _list;
    private readonly Label _status;
    private readonly StateOverlay _overlay;
    private List<ZsxqColumnTocItem> _items = new();
    private bool _loading;

    public ZsxqColumnForm(JtApiClient api, Action onUnauthorized, ZsxqColumnItem column)
    {
        _api = api;
        _onUnauthorized = onUnauthorized;
        _column = column;
        Theme.ApplyForm(this);
        Text = string.IsNullOrWhiteSpace(column.Name) ? "专栏" : column.Name;
        StartPosition = FormStartPosition.CenterParent;
        Width = 900;
        Height = 680;
        MinimumSize = new Size(640, 420);

        var header = new Panel { Dock = DockStyle.Top, Height = 56, BackColor = Theme.Background, Padding = new Padding(16, 10, 16, 6) };
        var title = new Label
        {
            Dock = DockStyle.Top,
            Height = 26,
            Text = column.Name,
            Font = Theme.PageTitleFont,
            ForeColor = Theme.Text,
            AutoEllipsis = true,
        };
        var sub = new Label
        {
            Dock = DockStyle.Top,
            Height = 18,
            Text = $"共 {column.TopicsCount} 篇" + (string.IsNullOrWhiteSpace(column.Description) ? "" : " · " + column.Description),
            Font = Theme.SmallFont,
            ForeColor = Theme.Muted,
            AutoEllipsis = true,
        };
        header.Controls.Add(sub);
        header.Controls.Add(title);

        _list = new ThemedListView
        {
            Dock = DockStyle.Fill,
            View = View.Details,
            FullRowSelect = true,
            MultiSelect = false,
            HideSelection = false,
            HeaderStyle = ColumnHeaderStyle.Nonclickable,
        };
        _list.Columns.Add("标题", 620);
        _list.Columns.Add("时间", 160);
        _list.DoubleClick += async (_, _) => await OpenSelectedAsync();

        _overlay = new StateOverlay();
        _overlay.ActionClicked += async (_, _) => await LoadAsync();

        _status = new Label { Dock = DockStyle.Bottom, Height = 26, ForeColor = Theme.Muted, Font = Theme.SmallFont, TextAlign = ContentAlignment.MiddleLeft, Padding = new Padding(8, 0, 0, 0) };

        var card = new CardPanel { Dock = DockStyle.Fill, Padding = new Padding(8), CornerRadius = 12 };
        card.Controls.Add(_list);
        card.Controls.Add(_overlay);

        var host = new Panel { Dock = DockStyle.Fill, Padding = new Padding(12, 0, 12, 10), BackColor = Theme.Background };
        host.Controls.Add(card);

        Controls.Add(host);
        Controls.Add(_status);
        Controls.Add(header);

        Shown += async (_, _) => await LoadAsync();
    }

    private async Task LoadAsync()
    {
        if (_loading) return;
        _loading = true;
        _status.Text = "加载中...";
        try
        {
            _items = await _api.GetZsxqColumnTocAsync(_column.ColumnId);
            _list.BeginUpdate();
            _list.Items.Clear();
            foreach (var item in _items)
            {
                var lvi = new ListViewItem(string.IsNullOrWhiteSpace(item.Title) ? "无标题" : item.Title!) { Tag = item };
                lvi.SubItems.Add(FormatTime(item.SourceCreateTime));
                _list.Items.Add(lvi);
            }
            _list.EndUpdate();
            _overlay.HideState();
            _status.Text = $"共 {_items.Count} 篇";
        }
        catch (UnauthorizedException) { _onUnauthorized(); Close(); }
        catch (Exception ex)
        {
            if (_items.Count == 0) _overlay.ShowError("加载失败");
            _status.Text = "加载失败：" + ex.Message;
        }
        finally { _loading = false; }
    }

    private async Task OpenSelectedAsync()
    {
        if (_list.SelectedItems.Count == 0) return;
        var item = _list.SelectedItems[0].Tag as ZsxqColumnTocItem;
        if (item == null || string.IsNullOrWhiteSpace(item.Id)) return;
        try
        {
            var detail = await _api.GetZsxqTopicInfoAsync(item.Id);
            if (detail == null)
            {
                MessageBox.Show(this, "文章不存在或已删除", "知识星球", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            using (var form = new ZsxqReaderForm(detail))
            {
                form.ShowDialog(this);
            }
        }
        catch (UnauthorizedException) { _onUnauthorized(); Close(); }
        catch (Exception ex)
        {
            MessageBox.Show(this, ex.Message, "知识星球", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }

    private static string FormatTime(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return "";
        if (DateTime.TryParse(raw, out var dt)) return dt.ToString("yyyy-MM-dd HH:mm");
        return raw!.Length > 16 ? raw.Substring(0, 16).Replace('T', ' ') : raw;
    }
}
