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
    private readonly ComboBox _folder;
    private readonly Button _manageFolders;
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
    private List<NoteFolder> _folders = new();
    private bool _loading;
    private bool _updatingFolders;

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
        _view.SelectedIndexChanged += async (_, _) =>
        {
            if (_folder != null) _folder.Enabled = _view.SelectedIndex != 2;
            await LoadAsync();
        };

        _folder = new ComboBox
        {
            DropDownStyle = ComboBoxStyle.DropDownList,
            Width = 150,
            Font = Theme.BaseFont,
        };
        _folder.Items.Add(new FolderChoice(null, "全部文件夹"));
        _folder.Items.Add(new FolderChoice("none", "未分类"));
        _folder.SelectedIndex = 0;
        _folder.SelectedIndexChanged += async (_, _) => { if (!_updatingFolders) await LoadAsync(); };

        _manageFolders = Theme.CreateButton("管理文件夹");
        _manageFolders.Click += (_, _) =>
        {
            using var form = new FolderManagerForm(_api);
            form.ShowDialog(this);
            if (form.Unauthorized) _onUnauthorized();
            else if (form.Changed) _ = LoadAsync();
        };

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
            Height = 88,
            FlowDirection = FlowDirection.LeftToRight,
            WrapContents = true,
            Padding = new Padding(0, 8, 0, 4),
            BackColor = Theme.Background,
        };
        toolbar.Controls.AddRange(new Control[]
        {
            _search, searchButton, _view, _folder, _manageFolders, _newButton, _editButton,
            _deleteButton, _starButton, _restoreButton, _purgeButton, _refreshButton,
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

    internal int ItemCountForSmoke => _notes.Count;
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
            _folders = await _api.GetNoteFoldersAsync();
            RefreshFolderChoices();
            var folderFilter = (_folder.SelectedItem as FolderChoice)?.Id;
            _notes = await _api.GetNotesAsync(
                trash,
                starred,
                string.IsNullOrWhiteSpace(_search.Text) ? null : _search.Text,
                trash ? null : folderFilter);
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

    private void RefreshFolderChoices()
    {
        var current = (_folder.SelectedItem as FolderChoice)?.Id;
        _updatingFolders = true;
        _folder.Items.Clear();
        _folder.Items.Add(new FolderChoice(null, "全部文件夹"));
        _folder.Items.Add(new FolderChoice("none", "未分类"));
        foreach (var folder in _folders) _folder.Items.Add(new FolderChoice(folder.Id, folder.Name));
        var selected = 0;
        if (current != null && current != "none" && _folders.All(f => f.Id != current)) current = null;
        for (var i = 0; i < _folder.Items.Count; i++)
        {
            var id = ((FolderChoice)_folder.Items[i]).Id;
            if (id == current) { selected = i; break; }
        }
        _folder.SelectedIndex = selected;
        _updatingFolders = false;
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

internal sealed class FolderChoice
{
    public string? Id { get; }
    private readonly string _name;

    public FolderChoice(string? id, string name)
    {
        Id = id;
        _name = name;
    }

    public override string ToString() => _name;
}

internal sealed class FolderManagerForm : Form
{
    private readonly JtApiClient _api;
    private readonly ListBox _list;
    private readonly TextBox _name;
    private readonly Label _status;
    private List<NoteFolder> _folders = new();

    public bool Unauthorized { get; private set; }
    public bool Changed { get; private set; }

    public FolderManagerForm(JtApiClient api)
    {
        _api = api;
        Theme.ApplyForm(this);
        Text = "管理文件夹";
        StartPosition = FormStartPosition.CenterParent;
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        MinimizeBox = false;
        ClientSize = new Size(440, 460);

        var inputLabel = new Label { Text = "文件夹名称", AutoSize = true, Location = new Point(18, 16) };
        _name = Theme.CreateTextBox();
        _name.Location = new Point(18, 40);
        _name.Width = 280;
        var add = Theme.CreateButton("新建", true);
        add.Location = new Point(310, 38);
        add.Click += async (_, _) => await AddFolderAsync();

        _list = new ListBox
        {
            Location = new Point(18, 88),
            Size = new Size(404, 300),
            Font = Theme.BaseFont,
            IntegralHeight = false,
        };

        var rename = Theme.CreateButton("重命名");
        rename.Location = new Point(18, 402);
        rename.Click += async (_, _) => await RenameFolderAsync();
        var delete = Theme.CreateButton("删除");
        delete.Location = new Point(108, 402);
        delete.Click += async (_, _) => await DeleteFolderAsync();
        var close = Theme.CreateButton("关闭");
        close.Location = new Point(338, 402);
        close.DialogResult = DialogResult.OK;
        CancelButton = close;

        _status = new Label
        {
            Location = new Point(198, 408),
            Size = new Size(260, 24),
            ForeColor = Theme.Muted,
        };

        Controls.AddRange(new Control[]
        {
            inputLabel, _name, add, _list, rename, delete, close, _status,
        });
        Load += async (_, _) => await LoadAsync();
        _list.SelectedIndexChanged += (_, _) =>
        {
            if (_list.SelectedItem is FolderRow row) _name.Text = row.Name;
        };
    }

    private async Task LoadAsync()
    {
        try
        {
            _folders = await _api.GetNoteFoldersAsync();
            _list.Items.Clear();
            foreach (var folder in _folders) _list.Items.Add(new FolderRow(folder.Id, folder.Name));
            _status.Text = $"共 {_folders.Count} 个文件夹";
        }
        catch (Exception ex) { HandleError(ex); }
    }

    private async Task AddFolderAsync()
    {
        if (string.IsNullOrWhiteSpace(_name.Text)) return;
        try
        {
            await _api.CreateFolderAsync(_name.Text);
            Changed = true;
            _name.Text = "";
            await LoadAsync();
        }
        catch (Exception ex) { HandleError(ex); }
    }

    private async Task RenameFolderAsync()
    {
        if (_list.SelectedItem is not FolderRow row || string.IsNullOrWhiteSpace(_name.Text)) return;
        try
        {
            await _api.UpdateFolderAsync(row.Id, _name.Text);
            Changed = true;
            await LoadAsync();
        }
        catch (Exception ex) { HandleError(ex); }
    }

    private async Task DeleteFolderAsync()
    {
        if (_list.SelectedItem is not FolderRow row) return;
        if (MessageBox.Show(this, $"确定删除文件夹「{row.Name}」？其中的笔记会变为未分类。", "个人工作台",
                MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes) return;
        try
        {
            await _api.DeleteFolderAsync(row.Id);
            Changed = true;
            await LoadAsync();
        }
        catch (Exception ex) { HandleError(ex); }
    }

    private void HandleError(Exception ex)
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

    private sealed class FolderRow
    {
        public string Id { get; }
        public string Name { get; }
        public FolderRow(string id, string name) { Id = id; Name = name; }
        public override string ToString() => Name;
    }
}
