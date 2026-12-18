using System;
using System.Collections.Generic;
using System.Drawing;
using System.Linq;
using System.Threading.Tasks;
using System.Windows.Forms;
using JtWorkbench.Core;
using Newtonsoft.Json.Linq;

namespace JtWorkbench.App;

internal sealed class NotesPage : UserControl
{
    private readonly JtApiClient _api;
    private readonly Action _onUnauthorized;
    private readonly TextBox _search;
    private readonly ComboBox _view;
    private readonly Button _newButton;
    private readonly Button _editButton;
    private readonly Button _deleteButton;
    private readonly Button _starButton;
    private readonly Button _restoreButton;
    private readonly Button _purgeButton;
    private readonly Button _refreshButton;
    private readonly ListView _list;
    private readonly Label _status;
    private List<NoteItem> _notes = new();
    private bool _loading;

    public NotesPage(JtApiClient api, Action onUnauthorized)
    {
        _api = api;
        _onUnauthorized = onUnauthorized;
        BackColor = Theme.Background;

        _search = Theme.CreateTextBox();
        _search.Width = 240;
        _search.KeyDown += async (_, e) => { if (e.KeyCode == Keys.Enter) { e.SuppressKeyPress = true; await LoadAsync(); } };
        var searchButton = Theme.CreateButton("搜索");
        searchButton.Click += async (_, _) => await LoadAsync();

        _view = new ComboBox
        {
            DropDownStyle = ComboBoxStyle.DropDownList,
            Width = 110,
            Font = Theme.BaseFont,
            Items = { "全部", "加星", "回收站" },
            SelectedIndex = 0,
        };
        _view.SelectedIndexChanged += async (_, _) => await LoadAsync();

        _newButton = Theme.CreateButton("新建", true);
        _editButton = Theme.CreateButton("编辑");
        _deleteButton = Theme.CreateButton("删除");
        _starButton = Theme.CreateButton("加星/取消");
        _restoreButton = Theme.CreateButton("恢复");
        _purgeButton = Theme.CreateButton("彻底删除");
        _refreshButton = Theme.CreateButton("刷新");

        _newButton.Click += (_, _) => OpenEditor(null, null, false);
        _editButton.Click += async (_, _) => await EditSelectedAsync();
        _deleteButton.Click += async (_, _) => await DeleteSelectedAsync();
        _starButton.Click += async (_, _) => await ToggleStarAsync();
        _restoreButton.Click += async (_, _) => await RestoreSelectedAsync();
        _purgeButton.Click += async (_, _) => await PurgeSelectedAsync();
        _refreshButton.Click += async (_, _) => await LoadAsync();

        var toolbar = new FlowLayoutPanel
        {
            Dock = DockStyle.Top,
            Height = 48,
            FlowDirection = FlowDirection.LeftToRight,
            WrapContents = false,
            Padding = new Padding(0, 8, 0, 4),
            BackColor = Theme.Background,
        };
        toolbar.Controls.AddRange(new Control[]
        {
            _search, searchButton, _view, _newButton, _editButton, _deleteButton, _starButton,
            _restoreButton, _purgeButton, _refreshButton,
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
        _list.Columns.Add("标题", 360);
        _list.Columns.Add("文件夹", 120);
        _list.Columns.Add("更新时间", 150);
        _list.Columns.Add("标记", 100);
        _list.DoubleClick += async (_, _) => await EditSelectedAsync();
        _list.SelectedIndexChanged += (_, _) => UpdateButtons();

        Controls.Add(_list);
        Controls.Add(_status);
        Controls.Add(toolbar);

        Load += async (_, _) => await LoadAsync();
    }

    private bool TrashMode => _view.SelectedIndex == 2;

    private async Task LoadAsync()
    {
        if (_loading) return;
        _loading = true;
        _status.Text = "加载中…";
        try
        {
            var trash = TrashMode;
            var starred = _view.SelectedIndex == 1;
            _notes = await _api.GetNotesAsync(trash, starred, string.IsNullOrWhiteSpace(_search.Text) ? null : _search.Text);
            _list.BeginUpdate();
            _list.Items.Clear();
            foreach (var note in _notes)
            {
                var item = new ListViewItem(note.Title) { Tag = note };
                item.SubItems.Add(note.FolderName ?? "");
                item.SubItems.Add((note.UpdateTime ?? "").Replace("T", " ").Length > 16
                    ? (note.UpdateTime ?? "").Replace("T", " ").Substring(0, 16)
                    : (note.UpdateTime ?? "").Replace("T", " "));
                item.SubItems.Add(string.Join(" ", new[]
                {
                    note.Encrypted ? "加密" : "",
                    note.Starred ? "★" : "",
                    TrashMode && !string.IsNullOrEmpty(note.DeletedAt) ? "回收站" : "",
                }.Where(s => s.Length > 0)));
                _list.Items.Add(item);
            }
            _list.EndUpdate();
            _status.Text = $"共 {_notes.Count} 篇笔记";
            UpdateButtons();
        }
        catch (Exception ex)
        {
            HandleError(ex);
        }
        finally
        {
            _loading = false;
        }
    }

    private NoteItem? SelectedNote =>
        _list.SelectedItems.Count > 0 ? _list.SelectedItems[0].Tag as NoteItem : null;

    private void UpdateButtons()
    {
        var selected = SelectedNote != null;
        var trash = TrashMode;
        _newButton.Enabled = !trash;
        _editButton.Visible = !trash;
        _deleteButton.Visible = !trash;
        _starButton.Visible = !trash;
        _restoreButton.Visible = trash;
        _purgeButton.Visible = trash;
        _editButton.Enabled = selected;
        _deleteButton.Enabled = selected;
        _starButton.Enabled = selected;
        _restoreButton.Enabled = selected;
        _purgeButton.Enabled = selected;
    }

    private async Task EditSelectedAsync()
    {
        var note = SelectedNote;
        if (note == null) return;
        if (TrashMode)
        {
            MessageBox.Show(this, "回收站中的笔记请先恢复后再编辑。", "个人工作台", MessageBoxButtons.OK, MessageBoxIcon.Information);
            return;
        }
        try
        {
            if (note.Encrypted)
            {
                using var dialog = new PasswordDialog("请输入笔记密码");
                if (dialog.ShowDialog(this) != DialogResult.OK) return;
                var unlocked = await _api.UnlockNoteAsync(note.Id, dialog.Password);
                if (unlocked == null)
                {
                    MessageBox.Show(this, "密码不正确。", "个人工作台", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    return;
                }
                OpenEditor(unlocked, dialog.Password, true);
            }
            else
            {
                var fresh = await _api.GetNoteInfoAsync(note.Id) ?? note;
                OpenEditor(fresh, null, false);
            }
        }
        catch (Exception ex)
        {
            HandleError(ex);
        }
    }

    private void OpenEditor(NoteItem? note, string? password, bool encrypted)
    {
        using var form = new NoteEditForm(_api, note, password, encrypted);
        if (form.ShowDialog(this) == DialogResult.OK)
        {
            _ = LoadAsync();
        }
        else if (form.Unauthorized)
        {
            _onUnauthorized();
        }
    }

    private async Task DeleteSelectedAsync()
    {
        var note = SelectedNote;
        if (note == null) return;
        try
        {
            await _api.DeleteNoteAsync(note.Id);
            await LoadAsync();
        }
        catch (Exception ex) { HandleError(ex); }
    }

    private async Task ToggleStarAsync()
    {
        var note = SelectedNote;
        if (note == null) return;
        try
        {
            await _api.StarNoteAsync(note.Id, !note.Starred);
            await LoadAsync();
        }
        catch (Exception ex) { HandleError(ex); }
    }

    private async Task RestoreSelectedAsync()
    {
        var note = SelectedNote;
        if (note == null) return;
        try
        {
            await _api.RestoreNoteAsync(note.Id);
            await LoadAsync();
        }
        catch (Exception ex) { HandleError(ex); }
    }

    private async Task PurgeSelectedAsync()
    {
        var note = SelectedNote;
        if (note == null) return;
        if (MessageBox.Show(this, $"确定彻底删除「{note.Title}」？此操作不可恢复。", "个人工作台",
                MessageBoxButtons.YesNo, MessageBoxIcon.Warning) != DialogResult.Yes) return;
        try
        {
            await _api.PurgeNoteAsync(note.Id);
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

internal sealed class PasswordDialog : Form
{
    private readonly TextBox _input;
    public string Password => _input.Text;

    public PasswordDialog(string prompt)
    {
        Theme.ApplyForm(this);
        Text = "密码";
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        MinimizeBox = false;
        StartPosition = FormStartPosition.CenterParent;
        ClientSize = new Size(340, 150);
        var label = new Label { Text = prompt, AutoSize = true, Location = new Point(20, 18) };
        _input = Theme.CreateTextBox();
        _input.UseSystemPasswordChar = true;
        _input.Location = new Point(20, 48);
        _input.Width = 298;
        var ok = Theme.CreateButton("确定", true);
        ok.Location = new Point(152, 96);
        ok.DialogResult = DialogResult.OK;
        var cancel = Theme.CreateButton("取消");
        cancel.Location = new Point(236, 96);
        cancel.DialogResult = DialogResult.Cancel;
        AcceptButton = ok;
        CancelButton = cancel;
        Controls.AddRange(new Control[] { label, _input, ok, cancel });
    }
}
