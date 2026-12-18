using System;
using System.Collections.Generic;
using System.Drawing;
using System.Linq;
using System.Threading.Tasks;
using System.Windows.Forms;
using JtWorkbench.Core;
using Newtonsoft.Json.Linq;

namespace JtWorkbench.App;

internal sealed class RemindersPage : UserControl
{
    private readonly JtApiClient _api;
    private readonly Action _onUnauthorized;
    private readonly SegmentedControl _view;
    private readonly Button _newButton;
    private readonly Button _refreshButton;
    private readonly Button _moreButton;
    private readonly ThemedListView _list;
    private readonly StateOverlay _overlay;
    private readonly Label _status;
    private readonly ContextMenuStrip _menu;
    private readonly ToolStripMenuItem _menuEdit;
    private readonly ToolStripMenuItem _menuToggle;
    private readonly ToolStripMenuItem _menuDelete;
    private readonly System.Windows.Forms.Timer _statusTimer;
    private List<ReminderItem> _allItems = new();
    private List<ReminderItem> _items = new();
    private bool _loading;
    private string _defaultStatus = "";

    public RemindersPage(JtApiClient api, Action onUnauthorized)
    {
        _api = api;
        _onUnauthorized = onUnauthorized;
        BackColor = Theme.Background;

        var topBar = new Panel { Dock = DockStyle.Top, Height = 44, BackColor = Theme.Background };
        _view = new SegmentedControl
        {
            Items = new[] { "全部", "启用", "停用" },
            Location = new Point(0, 5),
            Size = new Size(192, 34),
            AccessibleName = "提醒筛选",
        };
        _view.SelectedIndexChanged += (_, _) => ApplyFilter();
        _newButton = Theme.CreateButton("新建提醒", ButtonKind.Primary);
        _newButton.AutoSize = false;
        _newButton.Size = new Size(104, 36);
        _newButton.Click += (_, _) => OpenEditor(null);
        _refreshButton = Theme.CreateIconButton(Icons.Refresh, "刷新", "刷新（F5）");
        _refreshButton.Size = new Size(36, 36);
        _refreshButton.Click += async (_, _) => await LoadAsync();
        _moreButton = Theme.CreateIconButton(Icons.More, "更多操作", "所选提醒的更多操作");
        _moreButton.Size = new Size(36, 36);
        _moreButton.Click += (_, _) => ShowMoreMenu();
        topBar.Controls.AddRange(new Control[] { _view, _moreButton, _refreshButton, _newButton });
        topBar.Resize += (_, _) => LayoutTopBar(topBar);
        topBar.Layout += (_, _) => LayoutTopBar(topBar);

        _menu = Theme.CreateContextMenu();
        _menuEdit = Theme.CreateMenuItem("编辑提醒", Icons.Edit, (_, _) => OpenEditor(SelectedItem));
        _menuEdit.ShortcutKeyDisplayString = "Enter";
        _menuToggle = Theme.CreateMenuItem("启用/停用", Icons.Check, async (_, _) => await ToggleAsync());
        _menuDelete = Theme.CreateMenuItem("删除", Icons.Delete, async (_, _) => await DeleteAsync());
        _menuDelete.ForeColor = Theme.Danger;
        _menu.Items.AddRange(new ToolStripItem[] { _menuEdit, _menuToggle, new ToolStripSeparator(), _menuDelete });
        _menu.Opening += (_, e) =>
        {
            UpdateActions();
            if (SelectedItem == null) e.Cancel = true;
        };

        var card = new CardPanel { Dock = DockStyle.Fill, Padding = new Padding(8), CornerRadius = 12 };
        _list = new ThemedListView
        {
            Dock = DockStyle.Fill,
            RowHeight = 66,
            ContextMenuStrip = _menu,
            AccessibleName = "提醒列表",
        };
        _list.PaintRow += PaintReminderRow;
        _list.DoubleClick += (_, _) => OpenEditor(SelectedItem);
        _list.SelectedIndexChanged += (_, _) => UpdateActions();
        _list.MouseDown += (_, e) =>
        {
            if (e.Button != MouseButtons.Right) return;
            var hit = _list.HitTest(e.X, e.Y);
            if (hit.Item != null) hit.Item.Selected = true;
        };
        _overlay = new StateOverlay();
        _overlay.ActionClicked += (_, _) => OpenEditor(null);
        card.Controls.Add(_list);
        card.Controls.Add(_overlay);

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
        var hint = new Label
        {
            Dock = DockStyle.Right,
            Width = 262,
            ForeColor = Theme.Subtle,
            Font = Theme.SmallFont,
            TextAlign = ContentAlignment.MiddleRight,
            Text = "Enter 编辑 · Delete 删除 · 右键启停",
            BackColor = Color.Transparent,
        };
        statusBar.Controls.Add(_status);
        statusBar.Controls.Add(hint);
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

    internal int ItemCountForSmoke => _items.Count;

    private ReminderItem? SelectedItem =>
        _list.SelectedItems.Count > 0 ? _list.SelectedItems[0].Tag as ReminderItem : null;

    private void LayoutTopBar(Panel topBar)
    {
        const int y = 4;
        const int icon = 36;
        const int newW = 104;
        var newX = Math.Max(0, topBar.Width - newW);
        var refreshX = newX - 8 - icon;
        var moreX = refreshX - 4 - icon;
        _newButton.SetBounds(newX, y, newW, icon);
        _refreshButton.SetBounds(refreshX, y, icon, icon);
        _moreButton.SetBounds(moreX, y, icon, icon);
    }

    private void ShowMoreMenu()
    {
        UpdateActions();
        if (SelectedItem == null)
        {
            SetStatus("请先选择一条提醒", false, true);
            return;
        }
        _menu.Show(_moreButton, new Point(0, _moreButton.Height + 2));
    }

    private static string TypeLabel(ReminderItem item)
    {
        if (item.Lunar)
        {
            var months = new[] { "正", "二", "三", "四", "五", "六", "七", "八", "九", "十", "冬", "腊" };
            var days = new[]
            {
                "初一", "初二", "初三", "初四", "初五", "初六", "初七", "初八", "初九", "初十",
                "十一", "十二", "十三", "十四", "十五", "十六", "十七", "十八", "十九", "二十",
                "廿一", "廿二", "廿三", "廿四", "廿五", "廿六", "廿七", "廿八", "廿九", "三十",
            };
            var m = item.LunarMonth is >= 1 and <= 12 ? months[item.LunarMonth!.Value - 1] : "?";
            var d = item.LunarDay is >= 1 and <= 30 ? days[item.LunarDay!.Value - 1] : "?";
            return $"农历{(item.LunarLeap ? "闰" : "")}{m}月{d}";
        }
        return item.Type switch
        {
            "daily" => "每天",
            "weekly" => "每周",
            "monthly" => "每月",
            "yearly" => "每年",
            _ => "单次",
        };
    }

    private void UpdateActions()
    {
        var selected = SelectedItem != null;
        _moreButton.Enabled = selected;
        _menuEdit.Enabled = selected;
        _menuToggle.Enabled = selected;
        _menuDelete.Enabled = selected;
        var item = SelectedItem;
        _menuToggle.Text = item?.Enabled == false ? "启用提醒" : "停用提醒";
    }

    private void ApplyFilter()
    {
        var selectedId = SelectedItem?.Id;
        _items = _view.SelectedIndex switch
        {
            1 => _allItems.Where(i => i.Enabled).ToList(),
            2 => _allItems.Where(i => !i.Enabled).ToList(),
            _ => _allItems.ToList(),
        };
        _list.BeginUpdate();
        _list.Items.Clear();
        foreach (var item in _items)
        {
            var row = new ListViewItem(item.Title) { Tag = item, ImageIndex = 0 };
            _list.Items.Add(row);
        }
        _list.EndUpdate();
        if (selectedId != null)
        {
            foreach (ListViewItem row in _list.Items)
            {
                if (row.Tag is ReminderItem r && r.Id == selectedId)
                {
                    row.Selected = true;
                    row.EnsureVisible();
                    break;
                }
            }
        }
        UpdateActions();
        _defaultStatus = _allItems.Count == 0
            ? "共 0 条提醒"
            : _items.Count == _allItems.Count
                ? $"共 {_allItems.Count} 条提醒"
                : $"显示 {_items.Count} / {_allItems.Count} 条提醒";
        _status.ForeColor = Theme.Muted;
        _status.Text = _defaultStatus;
        if (_items.Count == 0)
        {
            if (_allItems.Count == 0)
            {
                _overlay.ShowEmpty(Icons.Reminder, "还没有提醒", "创建生日、纪念日或待办提醒，支持农历重复", "新建提醒");
            }
            else
            {
                _overlay.ShowEmpty(Icons.Reminder, "没有符合条件的提醒", "切换到「全部」查看其他提醒");
            }
            _overlay.BringToFront();
        }
        else
        {
            _overlay.HideState();
        }
    }

    private async Task LoadAsync()
    {
        if (_loading) return;
        _loading = true;
        if (_allItems.Count == 0) _overlay.ShowLoading("正在加载提醒…");
        else
        {
            _status.ForeColor = Theme.Muted;
            _status.Text = "正在刷新…";
        }
        try
        {
            _allItems = await _api.GetRemindersAsync();
            ApplyFilter();
        }
        catch (UnauthorizedException)
        {
            _onUnauthorized();
        }
        catch (Exception ex)
        {
            _defaultStatus = "";
            if (_allItems.Count == 0) _overlay.ShowError(ex.Message);
            SetStatus(ex.Message, true);
        }
        finally
        {
            _loading = false;
        }
    }

    private void PaintReminderRow(RowPaintEventArgs e)
    {
        if (e.Item.Tag is not ReminderItem item) return;
        var g = e.Graphics;
        var b = e.Bounds;
        var left = b.X + 14;
        var right = b.Right - 14;

        // 右侧：倒计时徽标
        var countdown = item.CountdownDays;
        var countdownText = countdown == null ? "—" : countdown == 0 ? "今天" : countdown > 0 ? $"{countdown} 天后" : "已过期";
        var countdownBack = countdown == null ? Theme.SurfaceAlt : countdown == 0 ? Theme.GoldSoft : countdown > 0 ? Theme.InfoSoft : Theme.DangerSoft;
        var countdownColor = countdown == null ? Theme.Muted : countdown == 0 ? Theme.Gold : countdown > 0 ? Theme.Primary : Theme.Danger;
        var countdownWidth = Math.Max(56, TextRenderer.MeasureText(countdownText, Theme.SmallFont).Width + 18);
        var countdownRect = new Rectangle(right - countdownWidth, b.Y + 10, countdownWidth, 22);
        Theme.FillRounded(g, countdownRect, 7f, e.Selected ? Color.White : countdownBack);
        TextRenderer.DrawText(g, countdownText, Theme.SmallFont, countdownRect, countdownColor,
            TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.SingleLine);

        // 启用/停用徽标
        var enabledText = item.Enabled ? "启用" : "停用";
        var enabledWidth = TextRenderer.MeasureText(enabledText, Theme.SmallFont).Width + 16;
        var enabledRect = new Rectangle(right - enabledWidth, b.Y + 36, enabledWidth, 20);
        Theme.FillRounded(g, enabledRect, 6f, e.Selected ? Color.White : item.Enabled ? Theme.PrimarySoft : Theme.SurfaceAlt);
        TextRenderer.DrawText(g, enabledText, Theme.SmallFont, enabledRect, item.Enabled ? Theme.Primary : Theme.Muted,
            TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.SingleLine);

        // 标题
        var title = string.IsNullOrWhiteSpace(item.Title) ? "未命名提醒" : item.Title;
        var titleRect = new Rectangle(left, b.Y + 9, Math.Max(40, countdownRect.Left - left - 10), 24);
        TextRenderer.DrawText(g, title, Theme.SectionFont, titleRect, item.Enabled ? Theme.Text : Theme.Muted,
            TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.SingleLine);

        // 第二行：重复方式 + 下次日期 + 备注
        var typeText = TypeLabel(item);
        var typeWidth = Math.Min(170, TextRenderer.MeasureText(typeText, Theme.SmallFont).Width + 16);
        var typeRect = new Rectangle(left, b.Y + 35, typeWidth, 20);
        Theme.FillRounded(g, typeRect, 6f, e.Selected ? Color.White : Theme.SurfaceAlt);
        TextRenderer.DrawText(g, typeText, Theme.SmallFont, typeRect, Theme.Muted,
            TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.SingleLine);

        var metaParts = new List<string>();
        if (!string.IsNullOrWhiteSpace(item.NextOccurrenceDate)) metaParts.Add("下次 " + item.NextOccurrenceDate);
        if (!string.IsNullOrWhiteSpace(item.RemindAt)) metaParts.Add(item.RemindAt!);
        if (!string.IsNullOrWhiteSpace(item.Description)) metaParts.Add(item.Description!.Trim());
        var meta = string.Join(" · ", metaParts);
        var metaX = typeRect.Right + 10;
        var metaRect = new Rectangle(metaX, b.Y + 35, Math.Max(20, enabledRect.Left - metaX - 8), 20);
        TextRenderer.DrawText(g, meta, Theme.SmallFont, metaRect, Theme.Muted,
            TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.SingleLine);
    }

    private void OpenEditor(ReminderItem? item)
    {
        using var form = new ReminderEditForm(_api, item);
        if (form.ShowDialog(this) == DialogResult.OK)
        {
            SetStatus(item == null ? "已创建提醒" : "已保存修改", false, true);
            _ = LoadAsync();
        }
        else if (form.Unauthorized) _onUnauthorized();
    }

    private async Task ToggleAsync()
    {
        var item = SelectedItem;
        if (item == null) return;
        try
        {
            await _api.ToggleReminderAsync(item.Id, !item.Enabled);
            SetStatus(item.Enabled ? "已停用提醒" : "已启用提醒", false, true);
            await LoadAsync();
        }
        catch (Exception ex) { HandleError(ex); }
    }

    private async Task DeleteAsync()
    {
        var item = SelectedItem;
        if (item == null) return;
        if (MessageBox.Show(this, $"确定删除提醒「{item.Title}」？", "个人工作台",
                MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes) return;
        try
        {
            await _api.DeleteReminderAsync(item.Id);
            SetStatus("已删除提醒", false, true);
            await LoadAsync();
        }
        catch (Exception ex) { HandleError(ex); }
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
        if (keyData == (Keys.Control | Keys.N))
        {
            _newButton.PerformClick();
            return true;
        }
        if (keyData == Keys.F5)
        {
            _ = LoadAsync();
            return true;
        }
        if (keyData == Keys.Enter && _list.Focused)
        {
            OpenEditor(SelectedItem);
            return true;
        }
        if (keyData == Keys.Delete && _list.Focused)
        {
            _ = DeleteAsync();
            return true;
        }
        return base.ProcessCmdKey(ref msg, keyData);
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            _statusTimer.Dispose();
            _menu.Dispose();
        }
        base.Dispose(disposing);
    }
}

internal sealed class ReminderEditForm : Form
{
    private readonly JtApiClient _api;
    private readonly ReminderItem? _item;
    private readonly TextBox _title;
    private readonly TextBox _description;
    private readonly ComboBox _type;
    private readonly CheckBox _hasDate;
    private readonly DateTimePicker _date;
    private readonly CheckBox _lunar;
    private readonly ComboBox _lunarMonth;
    private readonly ComboBox _lunarDay;
    private readonly CheckBox _lunarLeap;
    private readonly TextBox _remindAt;
    private readonly TextBox _offsets;
    private readonly CheckBox _enabled;
    private readonly Label _status;
    private readonly Button _save;

    public bool Unauthorized { get; private set; }

    public ReminderEditForm(JtApiClient api, ReminderItem? item)
    {
        _api = api;
        _item = item;
        Theme.StyleDialog(this, item == null ? "新建提醒" : "编辑提醒", new Size(560, 560));

        var content = new Panel
        {
            Dock = DockStyle.Fill,
            BackColor = Theme.Background,
            AutoScroll = true,
            Padding = new Padding(24, 16, 24, 8),
        };
        var width = ClientSize.Width - 48;
        int y = 16;

        Label AddLabel(string text, int atY, int x = 0)
        {
            var label = new Label
            {
                Text = text,
                AutoSize = true,
                ForeColor = Theme.Muted,
                Font = Theme.BaseFont,
                Location = new Point(24 + x, atY),
                BackColor = Color.Transparent,
            };
            content.Controls.Add(label);
            return label;
        }

        AddLabel("标题", y);
        _title = Theme.CreateTextBox("例如：妈妈生日");
        _title.Location = new Point(24, y + 22);
        _title.Size = new Size(width, 30);
        _title.Font = new Font(Theme.UiFontFamily, 10f);
        _title.Text = item?.Title ?? "";
        _title.AccessibleName = "标题";
        content.Controls.Add(_title);
        y += 66;

        AddLabel("备注", y);
        _description = Theme.CreateTextBox("可选，记录更多细节");
        _description.Location = new Point(24, y + 22);
        _description.Size = new Size(width, 56);
        _description.Multiline = true;
        _description.AcceptsReturn = true;
        _description.ScrollBars = ScrollBars.Vertical;
        _description.Text = item?.Description ?? "";
        _description.AccessibleName = "备注";
        content.Controls.Add(_description);
        y += 90;

        AddLabel("重复", y);
        _type = Theme.CreateComboBox();
        _type.Location = new Point(24, y + 22);
        _type.Width = 136;
        _type.Items.AddRange(new object[] { "单次", "每天", "每周", "每月", "每年" });
        var typeValue = item?.Type ?? "";
        _type.SelectedIndex = typeValue switch { "daily" => 1, "weekly" => 2, "monthly" => 3, "yearly" => 4, _ => 0 };
        _type.AccessibleName = "重复方式";
        content.Controls.Add(_type);

        _hasDate = Theme.CreateCheckBox("设置日期");
        _hasDate.Location = new Point(184, y + 26);
        _hasDate.Checked = !string.IsNullOrWhiteSpace(item?.EventDate) || item == null;
        _hasDate.CheckedChanged += (_, _) => UpdateLunarEnabled();
        content.Controls.Add(_hasDate);
        _date = new DateTimePicker
        {
            Format = DateTimePickerFormat.Custom,
            CustomFormat = "yyyy-MM-dd",
            Location = new Point(286, y + 22),
            Width = 170,
            Font = Theme.BaseFont,
        };
        if (DateTime.TryParse(item?.EventDate, out var parsed)) _date.Value = parsed;
        content.Controls.Add(_date);
        y += 66;

        _lunar = Theme.CreateCheckBox("农历每年");
        _lunar.Location = new Point(24, y + 2);
        _lunar.Checked = item?.Lunar ?? false;
        _lunar.CheckedChanged += (_, _) => UpdateLunarEnabled();
        content.Controls.Add(_lunar);

        _lunarMonth = Theme.CreateComboBox();
        _lunarMonth.Location = new Point(140, y);
        _lunarMonth.Width = 108;
        var lunarMonths = new[] { "正", "二", "三", "四", "五", "六", "七", "八", "九", "十", "冬", "腊" };
        var lunarDays = new[]
        {
            "初一", "初二", "初三", "初四", "初五", "初六", "初七", "初八", "初九", "初十",
            "十一", "十二", "十三", "十四", "十五", "十六", "十七", "十八", "十九", "二十",
            "廿一", "廿二", "廿三", "廿四", "廿五", "廿六", "廿七", "廿八", "廿九", "三十",
        };
        for (var i = 0; i < lunarMonths.Length; i++) _lunarMonth.Items.Add($"{i + 1}月({lunarMonths[i]})");
        _lunarMonth.SelectedIndex = Math.Min(11, Math.Max(0, (item?.LunarMonth ?? 1) - 1));
        _lunarMonth.AccessibleName = "农历月份";
        content.Controls.Add(_lunarMonth);

        _lunarDay = Theme.CreateComboBox();
        _lunarDay.Location = new Point(256, y);
        _lunarDay.Width = 96;
        for (var i = 0; i < lunarDays.Length; i++) _lunarDay.Items.Add(lunarDays[i]);
        _lunarDay.SelectedIndex = Math.Min(29, Math.Max(0, (item?.LunarDay ?? 1) - 1));
        _lunarDay.AccessibleName = "农历日期";
        content.Controls.Add(_lunarDay);

        _lunarLeap = Theme.CreateCheckBox("闰月");
        _lunarLeap.Location = new Point(364, y + 4);
        _lunarLeap.Checked = item?.LunarLeap ?? false;
        content.Controls.Add(_lunarLeap);
        y += 50;

        AddLabel("提醒时间", y);
        _remindAt = Theme.CreateTextBox("09:00");
        _remindAt.Location = new Point(24, y + 22);
        _remindAt.Width = 104;
        _remindAt.Text = string.IsNullOrWhiteSpace(item?.RemindAt) ? "09:00" : item!.RemindAt!;
        _remindAt.AccessibleName = "提醒时间";
        content.Controls.Add(_remindAt);

        AddLabel("提前天数（逗号分隔）", y, 120);
        _offsets = Theme.CreateTextBox("0");
        _offsets.Location = new Point(144, y + 22);
        _offsets.Width = 200;
        _offsets.Text = !string.IsNullOrWhiteSpace(item?.RemindOffsetsJson)
            ? item!.RemindOffsetsJson!
            : (item?.RemindOffsets?.ToString() ?? "0");
        _offsets.AccessibleName = "提前天数";
        content.Controls.Add(_offsets);

        _enabled = Theme.CreateCheckBox("启用");
        _enabled.Location = new Point(386, y + 26);
        _enabled.Checked = item?.Enabled ?? true;
        content.Controls.Add(_enabled);
        y += 66;

        var hint = new Label
        {
            Text = "支持农历重复（如生日、祭日）；提前天数为 0 表示当天提醒。",
            ForeColor = Theme.Subtle,
            Font = Theme.SmallFont,
            AutoSize = false,
            Location = new Point(24, y),
            Size = new Size(width, 20),
            BackColor = Color.Transparent,
        };
        content.Controls.Add(hint);
        UpdateLunarEnabled();

        var footer = new Panel
        {
            Dock = DockStyle.Bottom,
            Height = 64,
            BackColor = Theme.Background,
        };
        footer.Paint += (_, e) =>
        {
            using var pen = new Pen(Theme.Border, 1f);
            e.Graphics.DrawLine(pen, 0, 0, footer.Width, 0);
        };
        _status = new Label
        {
            AutoSize = false,
            Location = new Point(24, 14),
            Size = new Size(ClientSize.Width - 260, 36),
            Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right,
            ForeColor = Theme.Muted,
            TextAlign = ContentAlignment.MiddleLeft,
            AutoEllipsis = true,
            BackColor = Color.Transparent,
            Text = "填写完成后点击保存",
        };
        _save = Theme.CreateButton("保存", ButtonKind.Primary);
        _save.AutoSize = false;
        _save.Size = new Size(92, 36);
        _save.Location = new Point(ClientSize.Width - 24 - 92, 14);
        _save.Anchor = AnchorStyles.Top | AnchorStyles.Right;
        _save.Click += async (_, _) => await SaveAsync();
        var cancel = Theme.CreateButton("取消", ButtonKind.Secondary);
        cancel.AutoSize = false;
        cancel.Size = new Size(84, 36);
        cancel.Location = new Point(_save.Left - 10 - 84, 14);
        cancel.Anchor = AnchorStyles.Top | AnchorStyles.Right;
        cancel.DialogResult = DialogResult.Cancel;
        footer.Controls.AddRange(new Control[] { _status, _save, cancel });
        AcceptButton = _save;
        CancelButton = cancel;

        Controls.Add(content);
        Controls.Add(footer);
        Shown += (_, _) => _title.Focus();
    }

    private void UpdateLunarEnabled()
    {
        var lunar = _lunar.Checked;
        _lunarMonth.Enabled = lunar;
        _lunarDay.Enabled = lunar;
        _lunarLeap.Enabled = lunar;
        _hasDate.Enabled = !lunar;
        _date.Enabled = !lunar && _hasDate.Checked;
        _type.Enabled = !lunar;
    }

    private void SetStatus(string message, bool error = false)
    {
        if (IsDisposed) return;
        _status.ForeColor = error ? Theme.Danger : Theme.Muted;
        _status.Text = message;
    }

    private async Task SaveAsync()
    {
        if (string.IsNullOrWhiteSpace(_title.Text))
        {
            SetStatus("请输入标题", true);
            _title.Focus();
            return;
        }
        var offsetList = new List<int>();
        foreach (var part in _offsets.Text.Split(new[] { ',', '，' }, StringSplitOptions.RemoveEmptyEntries))
        {
            if (int.TryParse(part.Trim(), out var n) && n >= 0 && !offsetList.Contains(n)) offsetList.Add(n);
        }
        if (offsetList.Count == 0) offsetList.Add(0);
        offsetList.Sort((a, b) => b.CompareTo(a));
        var type = _type.SelectedIndex switch { 1 => "daily", 2 => "weekly", 3 => "monthly", 4 => "yearly", _ => "" };
        var lunar = _lunar.Checked;
        if (!lunar && type == "" && !_hasDate.Checked)
        {
            SetStatus("单次提醒需要设置日期", true);
            return;
        }
        var payload = new JObject
        {
            ["title"] = _title.Text.Trim(),
            ["description"] = string.IsNullOrWhiteSpace(_description.Text) ? null : _description.Text.Trim(),
            ["type"] = lunar ? "yearly" : (string.IsNullOrEmpty(type) ? null : type),
            ["lunar"] = lunar,
            ["lunarMonth"] = lunar ? _lunarMonth.SelectedIndex + 1 : null,
            ["lunarDay"] = lunar ? _lunarDay.SelectedIndex + 1 : null,
            ["lunarLeap"] = lunar ? _lunarLeap.Checked : null,
            ["remindOffsets"] = offsetList[0],
            ["remindOffsetsJson"] = string.Join(",", offsetList),
            ["remindAt"] = string.IsNullOrWhiteSpace(_remindAt.Text) ? "09:00" : _remindAt.Text.Trim(),
            ["eventDate"] = !lunar && _hasDate.Checked ? _date.Value.ToString("yyyy-MM-dd") : null,
            ["enabled"] = _enabled.Checked,
        };
        if (_item != null) payload["id"] = _item.Id;
        _save.Enabled = false;
        SetStatus("保存中…");
        try
        {
            await _api.SaveReminderAsync(payload);
            DialogResult = DialogResult.OK;
            Close();
        }
        catch (Exception ex)
        {
            if (ex is UnauthorizedException)
            {
                Unauthorized = true;
                DialogResult = DialogResult.Abort;
                Close();
                return;
            }
            SetStatus(ex.Message, true);
        }
        finally
        {
            if (!IsDisposed) _save.Enabled = true;
        }
    }
}
