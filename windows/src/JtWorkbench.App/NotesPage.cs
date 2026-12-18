using System;
using System.Collections.Generic;
using System.Drawing;
using System.Linq;
using System.Threading.Tasks;
using System.Windows.Forms;
using JtWorkbench.Core;

namespace JtWorkbench.App;

internal sealed class NotesPage : UserControl
{
    private readonly JtApiClient _api;
    private readonly Action _onUnauthorized;
    private readonly SearchBox _search;
    private readonly SegmentedControl _view;
    private readonly ComboBox _folder;
    private readonly Button _manageFolders;
    private readonly Button _newButton;
    private readonly Button _refreshButton;
    private readonly Button _moreButton;
    private readonly ThemedListView _list;
    private readonly StateOverlay _overlay;
    private readonly Label _status;
    private readonly Label _hint;
    private readonly ContextMenuStrip _menu;
    private readonly ToolStripMenuItem _menuEdit;
    private readonly ToolStripMenuItem _menuStar;
    private readonly ToolStripMenuItem _menuDelete;
    private readonly ToolStripMenuItem _menuRestore;
    private readonly ToolStripMenuItem _menuPurge;
    private readonly System.Windows.Forms.Timer _searchDebounce;
    private readonly System.Windows.Forms.Timer _statusTimer;
    private List<NoteItem> _notes = new();
    private List<NoteFolder> _folders = new();
    private bool _loading;
    private bool _reloadRequested;
    private bool _updatingFolders;
    private string _defaultStatus = "";

    public NotesPage(JtApiClient api, Action onUnauthorized)
    {
        _api = api;
        _onUnauthorized = onUnauthorized;
        BackColor = Theme.Background;
        _searchDebounce = new System.Windows.Forms.Timer { Interval = 300 };
        _searchDebounce.Tick += async (_, _) =>
        {
            _searchDebounce.Stop();
            await LoadAsync();
        };

        // ---- 顶部操作栏 ----
        var topBar = new Panel
        {
            Dock = DockStyle.Top,
            Height = 44,
            BackColor = Theme.Background,
        };
        _search = new SearchBox("搜索笔记标题或内容")
        {
            Location = new Point(0, 2),
            Size = new Size(300, 36),
            Anchor = AnchorStyles.Top | AnchorStyles.Left,
        };
        _search.SearchRequested += async (_, _) =>
        {
            _searchDebounce.Stop();
            await LoadAsync();
        };
        _newButton = Theme.CreateButton("新建笔记", ButtonKind.Primary);
        _newButton.AutoSize = false;
        _newButton.Size = new Size(104, 36);
        _newButton.Click += (_, _) => OpenEditor(null, null, false);
        _refreshButton = Theme.CreateIconButton(Icons.Refresh, "刷新", "刷新（F5）");
        _refreshButton.Size = new Size(36, 36);
        _refreshButton.Click += async (_, _) => await LoadAsync();
        _moreButton = Theme.CreateIconButton(Icons.More, "更多操作", "所选笔记的更多操作");
        _moreButton.Size = new Size(36, 36);
        _moreButton.Click += (_, _) => ShowMoreMenu();
        topBar.Controls.AddRange(new Control[] { _search, _moreButton, _refreshButton, _newButton });
        topBar.Resize += (_, _) => LayoutTopBar(topBar);
        topBar.Layout += (_, _) => LayoutTopBar(topBar);

        _search.InputTextChanged += (_, _) =>
        {
            _searchDebounce.Stop();
            _searchDebounce.Start();
        };

        // ---- 筛选栏 ----
        var filterBar = new Panel
        {
            Dock = DockStyle.Top,
            Height = 46,
            BackColor = Theme.Background,
        };
        _view = new SegmentedControl
        {
            Items = new[] { "全部", "加星", "回收站" },
            Location = new Point(0, 7),
            Size = new Size(210, 34),
            AccessibleName = "笔记视图",
        };
        _view.SelectedIndexChanged += async (_, _) =>
        {
            UpdateMoreButton();
            await LoadAsync();
        };
        _folder = Theme.CreateComboBox();
        _folder.Location = new Point(224, 9);
        _folder.Width = 168;
        _folder.AccessibleName = "按文件夹筛选";
        _folder.Items.Add(new FolderChoice(null, "全部文件夹"));
        _folder.Items.Add(new FolderChoice("none", "未分类"));
        _folder.SelectedIndex = 0;
        _folder.SelectedIndexChanged += async (_, _) =>
        {
            if (!_updatingFolders) await LoadAsync();
        };
        _manageFolders = Theme.CreateButton("管理文件夹", ButtonKind.Ghost);
        _manageFolders.AutoSize = false;
        _manageFolders.Size = new Size(112, 34);
        _manageFolders.Location = new Point(402, 7);
        _manageFolders.Click += (_, _) =>
        {
            using var form = new FolderManagerForm(_api);
            form.ShowDialog(this);
            if (form.Unauthorized) _onUnauthorized();
            else if (form.Changed) _ = LoadAsync();
        };
        filterBar.Controls.AddRange(new Control[] { _view, _folder, _manageFolders });

        // ---- 右键 / 更多菜单 ----
        _menu = Theme.CreateContextMenu();
        _menuEdit = Theme.CreateMenuItem("编辑笔记", Icons.Edit, async (_, _) => await EditSelectedAsync());
        _menuEdit.ShortcutKeyDisplayString = "Enter";
        _menuStar = Theme.CreateMenuItem("加星", Icons.Star, async (_, _) => await ToggleStarAsync());
        _menuDelete = Theme.CreateMenuItem("移入回收站", Icons.Delete, async (_, _) => await DeleteSelectedAsync());
        _menuRestore = Theme.CreateMenuItem("恢复", Icons.Restore, async (_, _) => await RestoreSelectedAsync());
        _menuPurge = Theme.CreateMenuItem("彻底删除", Icons.Delete, async (_, _) => await PurgeSelectedAsync());
        _menuPurge.ForeColor = Theme.Danger;
        _menu.Items.AddRange(new ToolStripItem[]
        {
            _menuEdit, _menuStar, new ToolStripSeparator(), _menuDelete, _menuRestore, _menuPurge,
        });
        _menu.Opening += (_, e) =>
        {
            UpdateActions();
            if (SelectedNote == null) e.Cancel = true;
        };

        // ---- 列表卡片 ----
        var card = new CardPanel
        {
            Dock = DockStyle.Fill,
            Padding = new Padding(8),
            CornerRadius = 12,
        };
        _list = new ThemedListView
        {
            Dock = DockStyle.Fill,
            RowHeight = 66,
            ContextMenuStrip = _menu,
            AccessibleName = "笔记列表",
        };
        _list.PaintRow += PaintNoteRow;
        _list.DoubleClick += async (_, _) => await EditSelectedAsync();
        _list.SelectedIndexChanged += (_, _) =>
        {
            UpdateActions();
        };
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
            else if (TrashMode)
            {
                _view.SelectedIndex = 0;
            }
            else
            {
                OpenEditor(null, null, false);
            }
        };
        card.Controls.Add(_list);
        card.Controls.Add(_overlay);

        // ---- 底部状态栏 ----
        var statusBar = new Panel
        {
            Dock = DockStyle.Bottom,
            Height = 30,
            BackColor = Theme.Background,
        };
        _status = new Label
        {
            Dock = DockStyle.Fill,
            ForeColor = Theme.Muted,
            TextAlign = ContentAlignment.MiddleLeft,
            Padding = new Padding(4, 0, 0, 0),
            BackColor = Color.Transparent,
        };
        _hint = new Label
        {
            Dock = DockStyle.Right,
            Width = 296,
            ForeColor = Theme.Subtle,
            Font = Theme.SmallFont,
            TextAlign = ContentAlignment.MiddleRight,
            Text = "Ctrl+N 新建 · Ctrl+F 搜索 · Enter 编辑",
            BackColor = Color.Transparent,
        };
        statusBar.Controls.Add(_status);
        statusBar.Controls.Add(_hint);
        _statusTimer = new System.Windows.Forms.Timer { Interval = 3600 };
        _statusTimer.Tick += (_, _) =>
        {
            _statusTimer.Stop();
            _status.ForeColor = Theme.Muted;
            _status.Text = _defaultStatus;
        };

        Controls.Add(card);
        Controls.Add(statusBar);
        Controls.Add(filterBar);
        Controls.Add(topBar);

        Load += async (_, _) => await LoadAsync();
    }

    internal int ItemCountForSmoke => _notes.Count;

    private bool TrashMode => _view.SelectedIndex == 2;

    private NoteItem? SelectedNote =>
        _list.SelectedItems.Count > 0 ? _list.SelectedItems[0].Tag as NoteItem : null;

    private void LayoutTopBar(Panel topBar)
    {
        const int y = 4;
        var newWidth = 104;
        var iconSize = 36;
        var newX = Math.Max(0, topBar.Width - newWidth);
        var refreshX = newX - 8 - iconSize;
        var moreX = refreshX - 4 - iconSize;
        _newButton.SetBounds(newX, y, newWidth, iconSize);
        _refreshButton.SetBounds(refreshX, y, iconSize, iconSize);
        _moreButton.SetBounds(moreX, y, iconSize, iconSize);
        var searchWidth = Math.Min(320, Math.Max(140, moreX - 16));
        _search.SetBounds(0, y, searchWidth, iconSize);
    }

    private void ShowMoreMenu()
    {
        UpdateActions();
        if (SelectedNote == null)
        {
            SetStatus("请先选择一篇笔记", false, true);
            return;
        }
        _menu.Show(_moreButton, new Point(0, _moreButton.Height + 2));
    }

    private async Task LoadAsync()
    {
        if (_loading)
        {
            _reloadRequested = true;
            return;
        }
        _loading = true;
        var selectedId = SelectedNote?.Id;
        var hadItems = _notes.Count > 0;
        if (!hadItems)
        {
            _overlay.ShowLoading("正在加载笔记…");
            _defaultStatus = "";
            _status.ForeColor = Theme.Muted;
            _status.Text = "加载中…";
        }
        else
        {
            _status.ForeColor = Theme.Muted;
            _status.Text = "正在刷新…";
        }
        try
        {
            var trash = TrashMode;
            var starred = _view.SelectedIndex == 1;
            _folders = await _api.GetNoteFoldersAsync();
            RefreshFolderChoices();
            var folderFilter = trash ? null : (_folder.SelectedItem as FolderChoice)?.Id;
            var keyword = string.IsNullOrWhiteSpace(_search.Text) ? null : _search.Text.Trim();
            _notes = await _api.GetNotesAsync(trash, starred, keyword, folderFilter);

            _list.BeginUpdate();
            _list.Items.Clear();
            foreach (var note in _notes)
            {
                var item = new ListViewItem(string.IsNullOrWhiteSpace(note.Title) ? "无标题笔记" : note.Title)
                {
                    Tag = note,
                    ImageIndex = 0,
                };
                _list.Items.Add(item);
            }
            _list.EndUpdate();
            if (selectedId != null)
            {
                foreach (ListViewItem item in _list.Items)
                {
                    if (item.Tag is NoteItem n && n.Id == selectedId)
                    {
                        item.Selected = true;
                        item.EnsureVisible();
                        break;
                    }
                }
            }
            UpdateActions();

            if (_notes.Count == 0)
            {
                _defaultStatus = trash ? "回收站是空的" : "共 0 篇笔记";
                _status.ForeColor = Theme.Muted;
                _status.Text = _defaultStatus;
                if (trash)
                {
                    _overlay.ShowEmpty(Icons.Delete, "回收站是空的", "删除的笔记会先移到这里，可随时恢复");
                }
                else if (!string.IsNullOrWhiteSpace(_search.Text))
                {
                    _overlay.ShowEmpty(Icons.Search, "没有找到匹配的笔记", "换个关键词试试，或清空搜索条件", "清空搜索");
                }
                else
                {
                    _overlay.ShowEmpty(Icons.Note, "还没有笔记", "记录下此刻的想法，随时可以回来修改", "新建笔记");
                }
                _overlay.BringToFront();
            }
            else
            {
                _overlay.HideState();
                _defaultStatus = !string.IsNullOrWhiteSpace(_search.Text)
                    ? $"找到 {_notes.Count} 篇笔记"
                    : trash ? $"回收站 {_notes.Count} 篇" : $"共 {_notes.Count} 篇笔记";
                _status.ForeColor = Theme.Muted;
                _status.Text = _defaultStatus;
            }
        }
        catch (UnauthorizedException)
        {
            _onUnauthorized();
        }
        catch (Exception ex)
        {
            _defaultStatus = "";
            if (_notes.Count == 0) _overlay.ShowError(ex.Message);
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

    private void RefreshFolderChoices()
    {
        var current = (_folder.SelectedItem as FolderChoice)?.Id;
        _updatingFolders = true;
        try
        {
            _folder.Items.Clear();
            _folder.Items.Add(new FolderChoice(null, "全部文件夹"));
            _folder.Items.Add(new FolderChoice("none", "未分类"));
            foreach (var folder in _folders) _folder.Items.Add(new FolderChoice(folder.Id, folder.Name));
            var selected = 0;
            if (current != null && current != "none" && _folders.All(f => f.Id != current)) current = null;
            for (var i = 0; i < _folder.Items.Count; i++)
            {
                var id = ((FolderChoice)_folder.Items[i]).Id;
                if (id == current)
                {
                    selected = i;
                    break;
                }
            }
            _folder.SelectedIndex = selected;
        }
        finally
        {
            _updatingFolders = false;
        }
    }

    private void UpdateActions()
    {
        var selected = SelectedNote != null;
        var trash = TrashMode;
        _moreButton.Enabled = selected;
        _newButton.Enabled = !trash;
        _folder.Enabled = !trash;
        _manageFolders.Enabled = !trash;
        _menuEdit.Visible = !trash;
        _menuStar.Visible = !trash;
        _menuDelete.Visible = !trash;
        _menuRestore.Visible = trash;
        _menuPurge.Visible = trash;
        _menuEdit.Enabled = selected;
        _menuStar.Enabled = selected;
        _menuDelete.Enabled = selected;
        _menuRestore.Enabled = selected;
        _menuPurge.Enabled = selected;
        var note = SelectedNote;
        _menuStar.Text = note?.Starred == true ? "取消加星" : "加星";
        _menuStar.ForeColor = Theme.Text;
        _menuStar.Image = null;
        _hint.Text = trash
            ? "Delete 彻底删除 · 右键查看更多操作"
            : selected
                ? "Enter 编辑 · Delete 移入回收站 · 右键查看更多"
                : "Ctrl+N 新建 · Ctrl+F 搜索 · Enter 编辑";
    }

    private void UpdateMoreButton()
    {
        if (_moreButton == null) return;
        UpdateActions();
    }

    private void PaintNoteRow(RowPaintEventArgs e)
    {
        if (e.Item.Tag is not NoteItem note) return;
        var g = e.Graphics;
        var b = e.Bounds;
        var left = b.X + 14;
        var right = b.Right - 14;
        var trash = TrashMode;

        // 右侧徽标
        var badgeRight = right;
        if (note.Starred)
        {
            DrawGlyph(g, Icons.StarFilled, new Rectangle(badgeRight - 18, b.Y + 12, 18, 18), Theme.Gold);
            badgeRight -= 24;
        }
        if (note.Encrypted)
        {
            DrawGlyph(g, Icons.Lock, new Rectangle(badgeRight - 18, b.Y + 12, 18, 18), Theme.Muted);
            badgeRight -= 24;
        }

        // 标题
        var title = string.IsNullOrWhiteSpace(note.Title) ? "无标题笔记" : note.Title;
        var titleRect = new Rectangle(left, b.Y + 9, Math.Max(40, badgeRight - left), 24);
        TextRenderer.DrawText(g, title, Theme.SectionFont, titleRect, Theme.Text,
            TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.SingleLine);

        // 第二行：文件夹标签 + 时间
        var metaY = b.Y + 35;
        var folderName = string.IsNullOrWhiteSpace(note.FolderName) ? "未分类" : note.FolderName!;
        var chipWidth = Math.Min(170, TextRenderer.MeasureText(folderName, Theme.SmallFont).Width + 16);
        var chipRect = new Rectangle(left, metaY, Math.Max(36, chipWidth), 20);
        Theme.FillRounded(g, chipRect, 6f, e.Selected ? Color.White : Theme.InfoSoft);
        TextRenderer.DrawText(g, folderName, Theme.SmallFont, chipRect, Theme.Primary,
            TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.SingleLine);

        var timeText = trash && !string.IsNullOrWhiteSpace(note.DeletedAt)
            ? "删除于 " + FormatTime(note.DeletedAt)
            : "更新于 " + FormatTime(note.UpdateTime);
        var timeX = chipRect.Right + 10;
        var timeRect = new Rectangle(timeX, metaY, Math.Max(20, right - timeX), 20);
        TextRenderer.DrawText(g, timeText, Theme.SmallFont, timeRect, Theme.Muted,
            TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.SingleLine);
    }

    private static void DrawGlyph(Graphics g, string glyph, Rectangle bounds, Color color)
    {
        TextRenderer.DrawText(g, glyph, Theme.GlyphFont, bounds, color,
            TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.SingleLine);
    }

    private static string FormatTime(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return "—";
        var text = value!.Replace("T", " ");
        return text.Length > 16 ? text.Substring(0, 16) : text;
    }

    private void SetStatus(string message, bool error = false, bool temporary = false)
    {
        if (IsDisposed) return;
        _statusTimer.Stop();
        _status.ForeColor = error ? Theme.Danger : Theme.Muted;
        _status.Text = message;
        if (temporary)
        {
            _statusTimer.Start();
        }
    }

    protected override bool ProcessCmdKey(ref Message msg, Keys keyData)
    {
        if (keyData == (Keys.Control | Keys.N))
        {
            if (!TrashMode) _newButton.PerformClick();
            return true;
        }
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
        var editingText = _search.ContainsFocus || _folder.Focused;
        if (!editingText)
        {
            if (keyData == Keys.Delete)
            {
                if (TrashMode) _ = PurgeSelectedAsync();
                else _ = DeleteSelectedAsync();
                return true;
            }
            if (keyData == Keys.Enter && _list.Focused)
            {
                _ = EditSelectedAsync();
                return true;
            }
        }
        return base.ProcessCmdKey(ref msg, keyData);
    }

    private async Task EditSelectedAsync()
    {
        var note = SelectedNote;
        if (note == null) return;
        if (TrashMode)
        {
            SetStatus("回收站中的笔记请先恢复后再编辑", false, true);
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
                    SetStatus("密码不正确", true, true);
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
            SetStatus(note == null ? "已创建笔记" : "已保存修改", false, true);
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
        if (MessageBox.Show(this, $"确定将「{note.Title}」移入回收站吗？", "个人工作台",
                MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes) return;
        try
        {
            await _api.DeleteNoteAsync(note.Id);
            SetStatus("已移入回收站", false, true);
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
            SetStatus(note.Starred ? "已取消加星" : "已加星", false, true);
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
            SetStatus("已恢复笔记", false, true);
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
            SetStatus("已彻底删除", false, true);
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
        SetStatus(ex.Message, true);
        if (!IsDisposed) MessageBox.Show(this, ex.Message, "个人工作台", MessageBoxButtons.OK, MessageBoxIcon.Warning);
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            _searchDebounce.Dispose();
            _statusTimer.Dispose();
            _menu.Dispose();
        }
        base.Dispose(disposing);
    }
}

internal sealed class PasswordDialog : Form
{
    private readonly TextBox _input;
    public string Password => _input.Text;

    public PasswordDialog(string prompt)
    {
        Theme.StyleDialog(this, "输入密码", new Size(384, 188));

        var icon = new Label
        {
            Text = Icons.Lock,
            Font = new Font("Segoe MDL2 Assets", 18f),
            ForeColor = Theme.Primary,
            AutoSize = false,
            Location = new Point(22, 20),
            Size = new Size(36, 36),
            TextAlign = ContentAlignment.MiddleCenter,
            BackColor = Color.Transparent,
        };
        var label = new Label
        {
            Text = prompt,
            Font = Theme.SectionFont,
            ForeColor = Theme.Text,
            AutoSize = false,
            Location = new Point(66, 18),
            Size = new Size(294, 24),
            TextAlign = ContentAlignment.MiddleLeft,
        };
        var hint = new Label
        {
            Text = "该笔记已加密，请输入访问密码",
            Font = Theme.SmallFont,
            ForeColor = Theme.Muted,
            AutoSize = false,
            Location = new Point(66, 42),
            Size = new Size(294, 20),
            TextAlign = ContentAlignment.MiddleLeft,
        };
        _input = Theme.CreateTextBox("笔记密码");
        _input.Location = new Point(24, 82);
        _input.Size = new Size(336, 28);
        _input.Font = new Font(Theme.UiFontFamily, 10.5f);
        _input.UseSystemPasswordChar = true;
        _input.AccessibleName = "笔记密码";

        var ok = Theme.CreateButton("确定", ButtonKind.Primary);
        ok.AutoSize = false;
        ok.Size = new Size(92, 36);
        ok.Location = new Point(ClientSize.Width - 24 - 92, 132);
        ok.DialogResult = DialogResult.OK;
        var cancel = Theme.CreateButton("取消", ButtonKind.Secondary);
        cancel.AutoSize = false;
        cancel.Size = new Size(92, 36);
        cancel.Location = new Point(ok.Left - 10 - 92, 132);
        cancel.DialogResult = DialogResult.Cancel;

        AcceptButton = ok;
        CancelButton = cancel;
        Controls.AddRange(new Control[] { icon, label, hint, _input, ok, cancel });
        Shown += (_, _) => _input.Focus();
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
    private readonly Button _renameButton;
    private readonly Button _deleteButton;
    private readonly Button _addButton;
    private readonly StateOverlay _overlay;
    private List<NoteFolder> _folders = new();
    private string? _selectedId;

    public bool Unauthorized { get; private set; }
    public bool Changed { get; private set; }

    public FolderManagerForm(JtApiClient api)
    {
        _api = api;
        Theme.StyleDialog(this, "管理文件夹", new Size(500, 560));

        var title = new Label
        {
            Text = "文件夹",
            Font = Theme.SectionFont,
            ForeColor = Theme.Text,
            AutoSize = false,
            Location = new Point(24, 18),
            Size = new Size(200, 24),
        };
        var hint = new Label
        {
            Text = "用于给笔记分类；删除文件夹后，其中的笔记会变为未分类",
            Font = Theme.SmallFont,
            ForeColor = Theme.Muted,
            AutoSize = false,
            Location = new Point(24, 42),
            Size = new Size(452, 20),
        };
        var inputLabel = new Label
        {
            Text = "文件夹名称",
            Font = Theme.BaseFont,
            ForeColor = Theme.Text,
            AutoSize = false,
            Location = new Point(24, 74),
            Size = new Size(120, 20),
        };
        _name = Theme.CreateTextBox("输入新文件夹名称");
        _name.Location = new Point(24, 98);
        _name.Size = new Size(332, 30);
        _name.Font = new Font(Theme.UiFontFamily, 10f);
        _name.AccessibleName = "文件夹名称";
        _name.KeyDown += async (_, e) =>
        {
            if (e.KeyCode == Keys.Enter)
            {
                e.SuppressKeyPress = true;
                await AddFolderAsync();
            }
        };
        _addButton = Theme.CreateButton("新建", ButtonKind.Primary);
        _addButton.AutoSize = false;
        _addButton.Location = new Point(368, 96);
        _addButton.Size = new Size(108, 34);
        _addButton.Click += async (_, _) => await AddFolderAsync();

        var card = new CardPanel
        {
            Location = new Point(24, 146),
            Size = new Size(452, 324),
            Anchor = AnchorStyles.Top | AnchorStyles.Bottom | AnchorStyles.Left | AnchorStyles.Right,
            Padding = new Padding(8),
            CornerRadius = 12,
        };
        _list = new ListBox
        {
            Dock = DockStyle.Fill,
            BorderStyle = BorderStyle.None,
            DrawMode = DrawMode.OwnerDrawFixed,
            ItemHeight = 42,
            IntegralHeight = false,
            BackColor = Theme.Surface,
            ForeColor = Theme.Text,
            Font = Theme.BaseFont,
            AccessibleName = "文件夹列表",
        };
        _list.DrawItem += PaintFolderItem;
        _list.SelectedIndexChanged += (_, _) =>
        {
            if (_list.SelectedItem is FolderRow row)
            {
                _selectedId = row.Id;
                _name.Text = row.Name;
            }
            else
            {
                _selectedId = null;
            }
            UpdateButtons();
        };
        _list.DoubleClick += async (_, _) => await RenameFolderAsync();
        _overlay = new StateOverlay();
        card.Controls.Add(_list);
        card.Controls.Add(_overlay);

        _status = new Label
        {
            Location = new Point(24, 480),
            Size = new Size(452, 22),
            Anchor = AnchorStyles.Left | AnchorStyles.Right | AnchorStyles.Bottom,
            ForeColor = Theme.Muted,
            Font = Theme.SmallFont,
            AutoEllipsis = true,
            TextAlign = ContentAlignment.MiddleLeft,
        };
        _renameButton = Theme.CreateButton("重命名", ButtonKind.Secondary);
        _renameButton.AutoSize = false;
        _renameButton.Location = new Point(24, 512);
        _renameButton.Size = new Size(92, 34);
        _renameButton.Anchor = AnchorStyles.Left | AnchorStyles.Bottom;
        _renameButton.Click += async (_, _) => await RenameFolderAsync();
        _deleteButton = Theme.CreateButton("删除", ButtonKind.DangerGhost);
        _deleteButton.AutoSize = false;
        _deleteButton.Location = new Point(124, 512);
        _deleteButton.Size = new Size(80, 34);
        _deleteButton.Anchor = AnchorStyles.Left | AnchorStyles.Bottom;
        _deleteButton.Click += async (_, _) => await DeleteFolderAsync();
        var close = Theme.CreateButton("关闭", ButtonKind.Secondary);
        close.AutoSize = false;
        close.Location = new Point(ClientSize.Width - 24 - 92, 512);
        close.Size = new Size(92, 34);
        close.Anchor = AnchorStyles.Right | AnchorStyles.Bottom;
        close.DialogResult = DialogResult.OK;
        CancelButton = close;
        AcceptButton = _addButton;

        Controls.AddRange(new Control[]
        {
            title, hint, inputLabel, _name, _addButton, card, _status, _renameButton, _deleteButton, close,
        });
        Load += async (_, _) => await LoadAsync();
        Shown += (_, _) => _name.Focus();
    }

    private void PaintFolderItem(object? sender, DrawItemEventArgs e)
    {
        if (e.Index < 0 || e.Index >= _list.Items.Count) return;
        if (_list.Items[e.Index] is not FolderRow row) return;
        var g = e.Graphics;
        g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
        var selected = (e.State & DrawItemState.Selected) != 0;
        using (var bg = new SolidBrush(Theme.Surface)) g.FillRectangle(bg, e.Bounds);
        var rowRect = new Rectangle(e.Bounds.X + 4, e.Bounds.Y + 2, e.Bounds.Width - 8, e.Bounds.Height - 4);
        if (selected)
        {
            Theme.FillRounded(g, rowRect, 8f, Theme.PrimarySoft);
            var bar = new RectangleF(rowRect.X + 3f, rowRect.Y + 9f, 3f, rowRect.Height - 18f);
            Theme.FillRounded(g, bar, 1.5f, Theme.Primary);
        }
        var glyphRect = new Rectangle(rowRect.X + 16, rowRect.Y, 18, rowRect.Height);
        TextRenderer.DrawText(g, Icons.Folder, Theme.GlyphFont, glyphRect, selected ? Theme.Primary : Theme.Muted,
            TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.SingleLine);
        var textRect = new Rectangle(rowRect.X + 44, rowRect.Y, rowRect.Width - 52, rowRect.Height);
        TextRenderer.DrawText(g, row.Name, Theme.BaseFont, textRect, Theme.Text,
            TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.SingleLine);
    }

    private async Task LoadAsync()
    {
        try
        {
            _folders = await _api.GetNoteFoldersAsync();
            var selectId = _selectedId;
            _list.BeginUpdate();
            _list.Items.Clear();
            foreach (var folder in _folders) _list.Items.Add(new FolderRow(folder.Id, folder.Name));
            _list.EndUpdate();
            if (selectId != null)
            {
                for (var i = 0; i < _list.Items.Count; i++)
                {
                    if (_list.Items[i] is FolderRow row && row.Id == selectId)
                    {
                        _list.SelectedIndex = i;
                        break;
                    }
                }
            }
            UpdateStatus();
            UpdateButtons();
        }
        catch (Exception ex) { HandleError(ex); }
    }

    private void UpdateStatus(string? message = null, bool error = false)
    {
        if (message != null)
        {
            _status.ForeColor = error ? Theme.Danger : Theme.Muted;
            _status.Text = message;
            return;
        }
        _status.ForeColor = Theme.Muted;
        _status.Text = _folders.Count == 0 ? "还没有文件夹" : $"共 {_folders.Count} 个文件夹 · 选中后可重命名或删除";
        if (_folders.Count == 0)
        {
            _list.Visible = true;
            _overlay.ShowEmpty(Icons.Folder, "还没有文件夹", "在上方输入名称后点击新建");
        }
        else
        {
            _overlay.HideState();
        }
    }

    private void UpdateButtons()
    {
        var selected = _selectedId != null;
        _renameButton.Enabled = selected;
        _deleteButton.Enabled = selected;
    }

    private async Task AddFolderAsync()
    {
        var name = _name.Text.Trim();
        if (string.IsNullOrWhiteSpace(name))
        {
            UpdateStatus("请输入文件夹名称", true);
            _name.Focus();
            return;
        }
        try
        {
            _addButton.Enabled = false;
            await _api.CreateFolderAsync(name);
            Changed = true;
            _selectedId = null;
            _name.Text = "";
            UpdateStatus("已创建文件夹");
            await LoadAsync();
            if (_status.Text.StartsWith("共", StringComparison.Ordinal)) UpdateStatus("已创建文件夹");
        }
        catch (Exception ex) { HandleError(ex); }
        finally
        {
            if (!IsDisposed) _addButton.Enabled = true;
        }
    }

    private async Task RenameFolderAsync()
    {
        if (_list.SelectedItem is not FolderRow row)
        {
            UpdateStatus("请先选择要重命名的文件夹", true);
            return;
        }
        var name = _name.Text.Trim();
        if (string.IsNullOrWhiteSpace(name))
        {
            UpdateStatus("请输入新的文件夹名称", true);
            _name.Focus();
            return;
        }
        try
        {
            await _api.UpdateFolderAsync(row.Id, name);
            Changed = true;
            await LoadAsync();
            UpdateStatus("已重命名文件夹");
        }
        catch (Exception ex) { HandleError(ex); }
    }

    private async Task DeleteFolderAsync()
    {
        if (_list.SelectedItem is not FolderRow row)
        {
            UpdateStatus("请先选择要删除的文件夹", true);
            return;
        }
        if (MessageBox.Show(this, $"确定删除文件夹「{row.Name}」？其中的笔记会变为未分类。", "个人工作台",
                MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes) return;
        try
        {
            await _api.DeleteFolderAsync(row.Id);
            Changed = true;
            _selectedId = null;
            _name.Text = "";
            await LoadAsync();
            UpdateStatus("已删除文件夹");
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
        UpdateStatus(ex.Message, true);
    }

    private sealed class FolderRow
    {
        public string Id { get; }
        public string Name { get; }
        public FolderRow(string id, string name)
        {
            Id = id;
            Name = name;
        }
        public override string ToString() => Name;
    }
}
