using System;
using System.Collections.Generic;
using System.Drawing;
using System.Threading.Tasks;
using System.Windows.Forms;
using JtWorkbench.Core;
using Newtonsoft.Json.Linq;

namespace JtWorkbench.App;

internal sealed class RemindersPage : UserControl
{
    private readonly JtApiClient _api;
    private readonly Action _onUnauthorized;
    private readonly ListView _list;
    private readonly Label _status;
    private readonly Button _editButton;
    private readonly Button _deleteButton;
    private readonly Button _toggleButton;
    private List<ReminderItem> _items = new();

    public RemindersPage(JtApiClient api, Action onUnauthorized)
    {
        _api = api;
        _onUnauthorized = onUnauthorized;
        BackColor = Theme.Background;

        var toolbar = new FlowLayoutPanel
        {
            Dock = DockStyle.Top,
            Height = 48,
            Padding = new Padding(0, 8, 0, 4),
            WrapContents = false,
            BackColor = Theme.Background,
        };
        var add = Theme.CreateButton("新建", true);
        _editButton = Theme.CreateButton("编辑");
        _toggleButton = Theme.CreateButton("启用/停用");
        _deleteButton = Theme.CreateButton("删除");
        var refresh = Theme.CreateButton("刷新");
        add.Click += (_, _) => OpenEditor(null);
        _editButton.Click += (_, _) => OpenEditor(SelectedItem);
        _toggleButton.Click += async (_, _) => await ToggleAsync();
        _deleteButton.Click += async (_, _) => await DeleteAsync();
        refresh.Click += async (_, _) => await LoadAsync();
        toolbar.Controls.AddRange(new Control[] { add, _editButton, _toggleButton, _deleteButton, refresh });

        _status = new Label
        {
            Dock = DockStyle.Top,
            Height = 24,
            ForeColor = Theme.Muted,
            TextAlign = ContentAlignment.MiddleLeft,
        };

        _list = Theme.CreateListView();
        _list.Dock = DockStyle.Fill;
        _list.Columns.Add("标题", 260);
        _list.Columns.Add("重复", 90);
        _list.Columns.Add("下次日期", 120);
        _list.Columns.Add("倒计时", 100);
        _list.Columns.Add("启用", 70);
        _list.Columns.Add("备注", 220);
        _list.DoubleClick += (_, _) => OpenEditor(SelectedItem);
        _list.SelectedIndexChanged += (_, _) => UpdateButtons();

        Controls.Add(_list);
        Controls.Add(_status);
        Controls.Add(toolbar);
        Load += async (_, _) => await LoadAsync();
    }

    internal int ItemCountForSmoke => _items.Count;
    private ReminderItem? SelectedItem =>
        _list.SelectedItems.Count > 0 ? _list.SelectedItems[0].Tag as ReminderItem : null;

    private static readonly string[] LunarMonths = { "正", "二", "三", "四", "五", "六", "七", "八", "九", "十", "冬", "腊" };
    private static readonly string[] LunarDays =
    {
        "初一", "初二", "初三", "初四", "初五", "初六", "初七", "初八", "初九", "初十",
        "十一", "十二", "十三", "十四", "十五", "十六", "十七", "十八", "十九", "二十",
        "廿一", "廿二", "廿三", "廿四", "廿五", "廿六", "廿七", "廿八", "廿九", "三十",
    };

    private static string TypeLabel(ReminderItem item)
    {
        if (item.Lunar)
        {
            var m = item.LunarMonth is >= 1 and <= 12 ? LunarMonths[item.LunarMonth!.Value - 1] : "?";
            var d = item.LunarDay is >= 1 and <= 30 ? LunarDays[item.LunarDay!.Value - 1] : "?";
            return $"农历{(item.LunarLeap ? "闰" : "")}{m}月{d}日";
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

    private void UpdateButtons()
    {
        var selected = SelectedItem != null;
        _editButton.Enabled = selected;
        _toggleButton.Enabled = selected;
        _deleteButton.Enabled = selected;
    }

    private async Task LoadAsync()
    {
        _status.Text = "加载中…";
        try
        {
            _items = await _api.GetRemindersAsync();
            _list.BeginUpdate();
            _list.Items.Clear();
            foreach (var item in _items)
            {
                var row = new ListViewItem(item.Title) { Tag = item };
                row.SubItems.Add(TypeLabel(item));
                row.SubItems.Add(item.NextOccurrenceDate ?? "—");
                var days = item.CountdownDays;
                row.SubItems.Add(days == null ? "—" : days == 0 ? "今天" : days > 0 ? $"{days} 天后" : "已过期");
                row.SubItems.Add(item.Enabled ? "启用" : "停用");
                row.SubItems.Add(item.Description ?? "");
                _list.Items.Add(row);
            }
            _list.EndUpdate();
            _status.Text = $"共 {_items.Count} 条提醒";
            UpdateButtons();
        }
        catch (Exception ex) { HandleError(ex); }
    }

    private void OpenEditor(ReminderItem? item)
    {
        using var form = new ReminderEditForm(_api, item);
        if (form.ShowDialog(this) == DialogResult.OK) _ = LoadAsync();
        else if (form.Unauthorized) _onUnauthorized();
    }

    private async Task ToggleAsync()
    {
        var item = SelectedItem;
        if (item == null) return;
        try
        {
            await _api.ToggleReminderAsync(item.Id, !item.Enabled);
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
            await LoadAsync();
        }
        catch (Exception ex) { HandleError(ex); }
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

internal sealed class ReminderEditForm : Form
{
    private readonly JtApiClient _api;
    private readonly ReminderItem? _item;
    private readonly TextBox _title;
    private readonly TextBox _description;
    private readonly ComboBox _type;
    private readonly CheckBox _lunar;
    private readonly ComboBox _lunarMonth;
    private readonly ComboBox _lunarDay;
    private readonly CheckBox _lunarLeap;
    private readonly DateTimePicker _date;
    private readonly CheckBox _hasDate;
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
        Theme.ApplyForm(this);
        Text = item == null ? "新建提醒" : "编辑提醒";
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        MinimizeBox = false;
        StartPosition = FormStartPosition.CenterParent;
        ClientSize = new Size(500, 500);

        int y = 18;
        Controls.Add(new Label { Text = "标题", Location = new Point(22, y), AutoSize = true });
        _title = Theme.CreateTextBox();
        _title.Location = new Point(22, y + 22);
        _title.Width = 430;
        _title.Text = item?.Title ?? "";
        Controls.Add(_title);
        y += 66;

        Controls.Add(new Label { Text = "备注", Location = new Point(22, y), AutoSize = true });
        _description = Theme.CreateTextBox();
        _description.Location = new Point(22, y + 22);
        _description.Width = 430;
        _description.Height = 50;
        _description.Multiline = true;
        _description.Text = item?.Description ?? "";
        Controls.Add(_description);
        y += 84;

        Controls.Add(new Label { Text = "重复", Location = new Point(22, y), AutoSize = true });
        _type = new ComboBox
        {
            DropDownStyle = ComboBoxStyle.DropDownList,
            Location = new Point(22, y + 22),
            Width = 150,
            Font = Theme.BaseFont,
            Items = { "单次", "每天", "每周", "每月", "每年" },
        };
        var typeValue = item?.Type ?? "";
        _type.SelectedIndex = typeValue switch { "daily" => 1, "weekly" => 2, "monthly" => 3, "yearly" => 4, _ => 0 };
        Controls.Add(_type);

        _hasDate = new CheckBox
        {
            Text = "设置日期",
            Location = new Point(188, y + 22),
            AutoSize = true,
            Checked = !string.IsNullOrWhiteSpace(item?.EventDate) || item == null,
        };
        Controls.Add(_hasDate);
        _date = new DateTimePicker
        {
            Format = DateTimePickerFormat.Custom,
            CustomFormat = "yyyy-MM-dd",
            Location = new Point(280, y + 20),
            Width = 172,
            Font = Theme.BaseFont,
        };
        if (DateTime.TryParse(item?.EventDate, out var parsed)) _date.Value = parsed;
        Controls.Add(_date);
        y += 66;

        _lunar = new CheckBox
        {
            Text = "农历每年",
            Location = new Point(22, y + 2),
            AutoSize = true,
            Checked = item?.Lunar ?? false,
        };
        _lunar.CheckedChanged += (_, _) => UpdateLunarEnabled();
        Controls.Add(_lunar);

        _lunarMonth = new ComboBox
        {
            DropDownStyle = ComboBoxStyle.DropDownList,
            Location = new Point(140, y),
            Width = 86,
            Font = Theme.BaseFont,
        };
        var lunarMonths = new[] { "正", "二", "三", "四", "五", "六", "七", "八", "九", "十", "冬", "腊" };
        var lunarDays = new[]
        {
            "初一", "初二", "初三", "初四", "初五", "初六", "初七", "初八", "初九", "初十",
            "十一", "十二", "十三", "十四", "十五", "十六", "十七", "十八", "十九", "二十",
            "廿一", "廿二", "廿三", "廿四", "廿五", "廿六", "廿七", "廿八", "廿九", "三十",
        };
        for (var i = 0; i < lunarMonths.Length; i++) _lunarMonth.Items.Add($"{(i + 1)}月({lunarMonths[i]})");
        _lunarMonth.SelectedIndex = Math.Min(11, Math.Max(0, (item?.LunarMonth ?? 1) - 1));
        Controls.Add(_lunarMonth);

        _lunarDay = new ComboBox
        {
            DropDownStyle = ComboBoxStyle.DropDownList,
            Location = new Point(236, y),
            Width = 86,
            Font = Theme.BaseFont,
        };
        for (var i = 0; i < lunarDays.Length; i++) _lunarDay.Items.Add(lunarDays[i]);
        _lunarDay.SelectedIndex = Math.Min(29, Math.Max(0, (item?.LunarDay ?? 1) - 1));
        Controls.Add(_lunarDay);

        _lunarLeap = new CheckBox
        {
            Text = "闰月",
            Location = new Point(334, y + 2),
            AutoSize = true,
            Checked = item?.LunarLeap ?? false,
        };
        Controls.Add(_lunarLeap);
        y += 46;
        UpdateLunarEnabled();

        Controls.Add(new Label { Text = "提醒时间", Location = new Point(22, y), AutoSize = true });
        _remindAt = Theme.CreateTextBox();
        _remindAt.Location = new Point(22, y + 22);
        _remindAt.Width = 100;
        _remindAt.Text = string.IsNullOrWhiteSpace(item?.RemindAt) ? "09:00" : item!.RemindAt!;
        Controls.Add(_remindAt);

        Controls.Add(new Label { Text = "提前天数（逗号分隔）", Location = new Point(140, y), AutoSize = true });
        _offsets = Theme.CreateTextBox();
        _offsets.Location = new Point(140, y + 22);
        _offsets.Width = 200;
        _offsets.Text = !string.IsNullOrWhiteSpace(item?.RemindOffsetsJson)
            ? item!.RemindOffsetsJson!
            : (item?.RemindOffsets?.ToString() ?? "0");
        Controls.Add(_offsets);

        _enabled = new CheckBox
        {
            Text = "启用",
            Location = new Point(360, y + 22),
            AutoSize = true,
            Checked = item?.Enabled ?? true,
        };
        Controls.Add(_enabled);
        y += 66;

        _status = new Label
        {
            Location = new Point(22, y + 4),
            Size = new Size(430, 24),
            ForeColor = Theme.Muted,
        };
        Controls.Add(_status);

        _save = Theme.CreateButton("保存", true);
        _save.Location = new Point(258, 374);
        _save.Click += async (_, _) => await SaveAsync();
        var cancel = Theme.CreateButton("取消");
        cancel.Location = new Point(350, 374);
        cancel.DialogResult = DialogResult.Cancel;
        AcceptButton = _save;
        CancelButton = cancel;
        Controls.AddRange(new Control[] { _save, cancel });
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

    private async Task SaveAsync()
    {
        if (string.IsNullOrWhiteSpace(_title.Text))
        {
            _status.Text = "请输入标题";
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
            _status.Text = "单次提醒需要设置日期";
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
        _status.Text = "保存中…";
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
            _status.Text = ex.Message;
            MessageBox.Show(this, ex.Message, "个人工作台", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }
        finally
        {
            _save.Enabled = true;
        }
    }
}
