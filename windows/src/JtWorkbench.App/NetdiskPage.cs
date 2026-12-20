using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Linq;
using System.Threading.Tasks;
using System.Windows.Forms;
using JtWorkbench.Core;

namespace JtWorkbench.App;

internal enum NetdiskSpecialKind
{
    None,
    Music,
    Books,
}

internal sealed class NetdiskPage : UserControl
{
    private readonly JtApiClient _api;
    private readonly Action _onUnauthorized;
    private readonly NetdiskMountManager _mounts;
    private readonly MusicPlayback _playback;
    private readonly bool _canEdit;
    private readonly bool _canEditMusic;
    private readonly Action? _onViewModeChanged;
    private readonly Panel _topBar;
    private readonly Panel _fileBody;
    private readonly Panel _specialHost;
    private readonly Button _backButton;
    private readonly Label _pathLabel;
    private readonly Button _toggleButton;
    private readonly Button _refreshButton;
    private readonly Button _uploadButton;
    private readonly Button _newFolderButton;
    private readonly Button _mountButton;
    private readonly Button _downloadButton;
    private readonly Button _renameButton;
    private readonly Button _deleteButton;
    private readonly ThemedListView _list;
    private readonly StateOverlay _overlay;
    private readonly Label _status;
    private readonly Label _hint;
    private readonly ContextMenuStrip _menu;
    private readonly ToolStripMenuItem _menuOpen;
    private readonly ToolStripMenuItem _menuDownload;
    private readonly ToolStripMenuItem _menuRename;
    private readonly ToolStripMenuItem _menuDelete;
    private readonly System.Windows.Forms.Timer _statusTimer;
    private List<NetdiskItem> _entries = new();
    private string _currentDir = "";
    private bool _loading;
    private bool _reloadRequested;
    private bool _uploading;
    private bool _downloading;
    private string _defaultStatus = "";
    private NetdiskSpecialKind _specialKind = NetdiskSpecialKind.None;
    private NetdiskSpecialKind _specialControlKind = NetdiskSpecialKind.None;
    private UserControl? _specialControl;
    private bool _fileViewForSpecial;

    public NetdiskPage(
        JtApiClient api,
        Action onUnauthorized,
        NetdiskMountManager mounts,
        MusicPlayback playback,
        bool canEdit = true,
        bool canEditMusic = true,
        string initialDir = "",
        Action? onViewModeChanged = null)
    {
        _api = api;
        _onUnauthorized = onUnauthorized;
        _mounts = mounts;
        _playback = playback;
        _canEdit = canEdit;
        _canEditMusic = canEditMusic;
        _onViewModeChanged = onViewModeChanged;
        _currentDir = (initialDir ?? "").Trim('/');
        BackColor = Theme.Background;

        // ---- 顶部路径与操作栏 ----
        _topBar = new Panel { Dock = DockStyle.Top, Height = 44, BackColor = Theme.Background };
        _backButton = Theme.CreateIconButton("\uE72B", "返回上级", "返回上一级文件夹");
        _backButton.Size = new Size(36, 36);
        _backButton.Click += async (_, _) => await NavigateUpAsync();
        _pathLabel = new Label
        {
            AutoEllipsis = true,
            TextAlign = ContentAlignment.MiddleLeft,
            ForeColor = Theme.Text,
            Font = Theme.BaseBoldFont,
            BackColor = Color.Transparent,
            Text = "网盘",
        };
        _toggleButton = Theme.CreateButton("网盘视图", ButtonKind.Secondary);
        _toggleButton.AutoSize = false;
        _toggleButton.Size = new Size(96, 36);
        _toggleButton.Visible = false;
        _toggleButton.Click += (_, _) => ToggleSpecialView();
        _refreshButton = Theme.CreateIconButton(Icons.Refresh, "刷新", "刷新（F5）");
        _refreshButton.Size = new Size(36, 36);
        _refreshButton.Click += async (_, _) => await LoadAsync();
        _uploadButton = Theme.CreateButton("上传文件", ButtonKind.Primary);
        _uploadButton.AutoSize = false;
        _uploadButton.Size = new Size(98, 36);
        _uploadButton.Visible = _canEdit;
        _uploadButton.Click += async (_, _) => await UploadAsync();
        _newFolderButton = Theme.CreateButton("新建文件夹", ButtonKind.Secondary);
        _newFolderButton.AutoSize = false;
        _newFolderButton.Size = new Size(104, 36);
        _newFolderButton.Visible = _canEdit;
        _newFolderButton.Click += async (_, _) => await CreateFolderAsync();
        _mountButton = Theme.CreateButton("挂载到盘符", ButtonKind.Secondary);
        _mountButton.AutoSize = false;
        _mountButton.Size = new Size(112, 36);
        _mountButton.Visible = _canEdit;
        _mountButton.Click += (_, _) => ShowMountDialog();
        _topBar.Controls.AddRange(new Control[]
        {
            _backButton, _pathLabel, _mountButton, _newFolderButton, _uploadButton, _toggleButton, _refreshButton,
        });
        _topBar.Resize += (_, _) => LayoutTopBar(_topBar);
        _topBar.Layout += (_, _) => LayoutTopBar(_topBar);

        // ---- 选中项操作栏 ----
        var actionBar = new Panel { Dock = DockStyle.Top, Height = 46, BackColor = Theme.Background };
        _downloadButton = Theme.CreateButton("下载", ButtonKind.Secondary);
        _downloadButton.AutoSize = false;
        _downloadButton.Size = new Size(86, 34);
        _downloadButton.Location = new Point(0, 5);
        _downloadButton.Click += async (_, _) => await DownloadSelectedAsync();
        _renameButton = Theme.CreateButton("重命名", ButtonKind.Secondary);
        _renameButton.AutoSize = false;
        _renameButton.Size = new Size(88, 34);
        _renameButton.Location = new Point(94, 5);
        _renameButton.Visible = _canEdit;
        _renameButton.Click += async (_, _) => await RenameSelectedAsync();
        _deleteButton = Theme.CreateButton("删除", ButtonKind.DangerGhost);
        _deleteButton.AutoSize = false;
        _deleteButton.Size = new Size(82, 34);
        _deleteButton.Location = new Point(190, 5);
        _deleteButton.Visible = _canEdit;
        _deleteButton.Click += async (_, _) => await DeleteSelectedAsync();
        actionBar.Controls.AddRange(new Control[] { _downloadButton, _renameButton, _deleteButton });

        // ---- 右键菜单 ----
        _menu = Theme.CreateContextMenu();
        _menuOpen = Theme.CreateMenuItem("打开", Icons.Folder, async (_, _) => await OpenSelectedAsync());
        _menuDownload = Theme.CreateMenuItem("下载", Icons.Download, async (_, _) => await DownloadSelectedAsync());
        _menuRename = Theme.CreateMenuItem("重命名", Icons.Edit, async (_, _) => await RenameSelectedAsync());
        _menuDelete = Theme.CreateMenuItem("删除", Icons.Delete, async (_, _) => await DeleteSelectedAsync());
        _menuDelete.ForeColor = Theme.Danger;
        _menu.Items.AddRange(new ToolStripItem[]
        {
            _menuOpen, _menuDownload, new ToolStripSeparator(), _menuRename, _menuDelete,
        });
        _menu.Opening += (_, e) =>
        {
            UpdateActions();
            var selected = SelectedItem;
            if (selected == null)
            {
                e.Cancel = true;
                return;
            }
            _menuOpen.Visible = selected.IsDir;
            _menuDownload.Visible = !selected.IsDir;
            _menuRename.Visible = _canEdit;
            _menuDelete.Visible = _canEdit;
        };

        // ---- 文件列表 ----
        var card = new CardPanel { Dock = DockStyle.Fill, Padding = new Padding(8), CornerRadius = 12 };
        _list = new ThemedListView
        {
            Dock = DockStyle.Fill,
            RowHeight = 64,
            ContextMenuStrip = _menu,
            AccessibleName = "网盘文件列表",
        };
        _list.PaintRow += PaintNetdiskRow;
        _list.DoubleClick += async (_, _) => await OpenSelectedAsync();
        _list.SelectedIndexChanged += (_, _) => UpdateActions();
        _list.MouseDown += (_, e) =>
        {
            if (e.Button != MouseButtons.Right) return;
            var hit = _list.HitTest(e.X, e.Y);
            if (hit.Item != null) hit.Item.Selected = true;
        };
        _list.KeyDown += async (_, e) =>
        {
            if (e.KeyCode == Keys.Back && _currentDir.Length > 0)
            {
                e.Handled = true;
                await NavigateUpAsync();
            }
        };
        _overlay = new StateOverlay();
        _overlay.ActionClicked += async (_, _) =>
        {
            if (!string.IsNullOrWhiteSpace(_currentDir))
            {
                await NavigateUpAsync();
            }
            else
            {
                await UploadAsync();
            }
        };
        card.Controls.Add(_list);
        card.Controls.Add(_overlay);

        // ---- 状态栏 ----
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
            Width = 298,
            ForeColor = Theme.Subtle,
            Font = Theme.SmallFont,
            TextAlign = ContentAlignment.MiddleRight,
            Text = "双击打开/下载 · Backspace 返回 · F5 刷新",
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

        _fileBody = new Panel { Dock = DockStyle.Fill, BackColor = Theme.Background };
        _fileBody.Controls.Add(card);
        _fileBody.Controls.Add(statusBar);
        _fileBody.Controls.Add(actionBar);
        _specialHost = new Panel { Dock = DockStyle.Fill, BackColor = Theme.Background, Visible = false };

        Controls.Add(_fileBody);
        Controls.Add(_specialHost);
        Controls.Add(_topBar);

        Load += async (_, _) =>
        {
            UpdateSpecialViewState();
            await LoadAsync();
            UpdateSpecialViewState();
        };
    }

    internal int ItemCountForSmoke => _entries.Count;

    internal bool IsMusicSpecialViewForSmoke =>
        SpecialViewActive && _specialKind == NetdiskSpecialKind.Music && _specialControl is MusicPage;

    internal bool IsBooksSpecialViewForSmoke =>
        SpecialViewActive && _specialKind == NetdiskSpecialKind.Books && _specialControl is BooksPage;

    internal bool IsFileViewForSpecialForSmoke =>
        _specialKind != NetdiskSpecialKind.None && !SpecialViewActive;

    internal int EmbeddedMusicItemCountForSmoke => (_specialControl as MusicPage)?.ItemCountForSmoke ?? 0;

    internal int EmbeddedBooksItemCountForSmoke => (_specialControl as BooksPage)?.ItemCountForSmoke ?? 0;

    internal int EmbeddedBooksCoverCountForSmoke => (_specialControl as BooksPage)?.CoverCountForSmoke ?? 0;

    internal bool IsMusicViewVisible => SpecialViewActive && _specialKind == NetdiskSpecialKind.Music;

    private bool SpecialViewActive => _specialKind != NetdiskSpecialKind.None && !_fileViewForSpecial;

    private static NetdiskSpecialKind SpecialKindOf(string dir) => dir switch
    {
        "音乐" => NetdiskSpecialKind.Music,
        "书籍" => NetdiskSpecialKind.Books,
        _ => NetdiskSpecialKind.None,
    };

    internal void OpenFolder(string dir)
    {
        dir = (dir ?? "").Trim('/');
        if (string.Equals(dir, _currentDir, StringComparison.Ordinal))
        {
            if (SpecialKindOf(dir) != NetdiskSpecialKind.None && _fileViewForSpecial)
            {
                _fileViewForSpecial = false;
                UpdateSpecialViewState();
            }
            return;
        }
        _ = ChangeDirectoryAsync(dir);
    }

    internal void OpenFolderForSmoke(string dir) => OpenFolder(dir);

    internal void ToggleSpecialViewForSmoke() => ToggleSpecialView();

    private NetdiskItem? SelectedItem =>
        _list.SelectedItems.Count > 0 ? _list.SelectedItems[0].Tag as NetdiskItem : null;

    private void LayoutTopBar(Panel topBar)
    {
        const int y = 4;
        const int icon = 36;
        const int gap = 8;
        _backButton.SetBounds(0, y, icon, icon);
        var right = topBar.Width;
        if (_toggleButton.Visible)
        {
            _toggleButton.SetBounds(right - 96, y, 96, icon);
            right -= 96 + gap;
        }
        var refreshX = right - icon;
        _refreshButton.SetBounds(refreshX, y, icon, icon);
        right = refreshX - gap;
        if (_uploadButton.Visible)
        {
            _uploadButton.SetBounds(right - 98, y, 98, icon);
            right -= 98 + gap;
        }
        if (_newFolderButton.Visible)
        {
            _newFolderButton.SetBounds(right - 104, y, 104, icon);
            right -= 104 + gap;
        }
        if (_mountButton.Visible)
        {
            _mountButton.SetBounds(right - 112, y, 112, icon);
            right -= 112 + gap;
        }
        _pathLabel.SetBounds(42, y + 3, Math.Max(40, right - 42 - 8), icon - 6);
    }

    private string PathDisplay()
    {
        return string.IsNullOrEmpty(_currentDir) ? "网盘" : "网盘 / " + _currentDir.Replace("/", " / ");
    }

    private static string ParentOf(string path)
    {
        var idx = path.LastIndexOf('/');
        return idx < 0 ? "" : path.Substring(0, idx);
    }

    private async Task NavigateUpAsync()
    {
        if (_currentDir.Length == 0) return;
        await ChangeDirectoryAsync(ParentOf(_currentDir));
    }

    private async Task ChangeDirectoryAsync(string dir)
    {
        dir = (dir ?? "").Trim('/');
        var changed = !string.Equals(_currentDir, dir, StringComparison.Ordinal);
        if (changed)
        {
            _fileViewForSpecial = false;
            DisposeSpecialControl();
            _specialHost.Visible = false;
            _fileBody.Visible = true;
            _currentDir = dir;
        }
        await LoadAsync();
        UpdateSpecialViewState();
    }

    private void ToggleSpecialView()
    {
        if (_specialKind == NetdiskSpecialKind.None) return;
        _fileViewForSpecial = !_fileViewForSpecial;
        UpdateSpecialViewState();
    }

    private void UpdateSpecialViewState()
    {
        if (IsDisposed) return;
        var kind = SpecialKindOf(_currentDir);
        if (kind == NetdiskSpecialKind.None) DisposeSpecialControl();
        _specialKind = kind;
        var active = kind != NetdiskSpecialKind.None && !_fileViewForSpecial;
        _pathLabel.Text = PathDisplay();
        _backButton.Enabled = _currentDir.Length > 0;
        _toggleButton.Visible = kind != NetdiskSpecialKind.None;
        if (kind == NetdiskSpecialKind.Music) _toggleButton.Text = active ? "网盘视图" : "音乐视图";
        else if (kind == NetdiskSpecialKind.Books) _toggleButton.Text = active ? "网盘视图" : "书籍视图";
        _refreshButton.Visible = !active;
        _uploadButton.Visible = _canEdit && !active;
        _newFolderButton.Visible = _canEdit && !active;
        _mountButton.Visible = _canEdit && !active;
        if (active && kind != NetdiskSpecialKind.None)
        {
            _fileBody.Visible = false;
            _specialHost.Visible = true;
            _specialHost.BringToFront();
            EnsureSpecialControl(kind);
        }
        else
        {
            _specialHost.Visible = false;
            _fileBody.Visible = true;
            _fileBody.BringToFront();
        }
        LayoutTopBar(_topBar);
        _onViewModeChanged?.Invoke();
    }

    private void EnsureSpecialControl(NetdiskSpecialKind kind)
    {
        if (kind == NetdiskSpecialKind.None) return;
        if (_specialControl != null && _specialControlKind == kind) return;
        DisposeSpecialControl();
        UserControl control = kind == NetdiskSpecialKind.Music
            ? new MusicPage(_api, _onUnauthorized, _playback, canEdit: _canEditMusic)
            : new BooksPage(_api, _onUnauthorized);
        control.Dock = DockStyle.Fill;
        _specialControl = control;
        _specialControlKind = kind;
        _specialHost.Controls.Add(control);
        control.BringToFront();
    }

    private void DisposeSpecialControl()
    {
        if (_specialControl == null) return;
        try
        {
            _specialHost.Controls.Remove(_specialControl);
            _specialControl.Dispose();
        }
        catch
        {
            /* 忽略释放失败 */
        }
        _specialControl = null;
        _specialControlKind = NetdiskSpecialKind.None;
    }

    private async Task LoadAsync()
    {
        if (_loading)
        {
            _reloadRequested = true;
            return;
        }
        _loading = true;
        _backButton.Enabled = _currentDir.Length > 0;
        _pathLabel.Text = PathDisplay();
        _defaultStatus = "加载中…";
        _status.ForeColor = Theme.Muted;
        _status.Text = "加载中…";
        if (_entries.Count == 0) _overlay.ShowLoading("正在加载网盘目录…");
        try
        {
            var dir = _currentDir;
            var entries = await _api.GetNetdiskListAsync(dir);
            if (dir != _currentDir) return;
            _entries = entries;
            var selectedPath = SelectedItem?.Path;
            _list.BeginUpdate();
            _list.Items.Clear();
            foreach (var entry in _entries)
            {
                var row = new ListViewItem(entry.Name) { Tag = entry };
                _list.Items.Add(row);
            }
            _list.EndUpdate();
            if (selectedPath != null)
            {
                foreach (ListViewItem row in _list.Items)
                {
                    if (row.Tag is NetdiskItem item && item.Path == selectedPath)
                    {
                        row.Selected = true;
                        row.EnsureVisible();
                        break;
                    }
                }
            }
            _defaultStatus = $"{_entries.Count} 个项目";
            _status.ForeColor = Theme.Muted;
            _status.Text = _defaultStatus;
            if (_entries.Count == 0)
            {
                _overlay.ShowEmpty(
                    Icons.Folder,
                    _currentDir.Length == 0 ? "网盘里还没有文件" : "这个文件夹是空的",
                    _canEdit ? "上传文件或新建文件夹；也可以直接在百度网盘 App 中放入文件" : "暂无文件",
                    _canEdit ? "上传文件" : null);
                _overlay.BringToFront();
            }
            else
            {
                _overlay.HideState();
            }
            UpdateActions();
        }
        catch (UnauthorizedException)
        {
            _onUnauthorized();
        }
        catch (Exception ex)
        {
            _defaultStatus = "";
            if (_entries.Count == 0) _overlay.ShowError(ex.Message);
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

    private void UpdateActions()
    {
        var selected = SelectedItem;
        var hasSelection = selected != null;
        var isDir = selected?.IsDir ?? false;
        var busy = _uploading || _downloading;
        _downloadButton.Enabled = hasSelection && !isDir && !busy;
        _renameButton.Enabled = hasSelection && _canEdit && !busy;
        _deleteButton.Enabled = hasSelection && _canEdit && !busy;
        _menuOpen.Enabled = hasSelection && isDir;
        _menuDownload.Enabled = hasSelection && !isDir && !busy;
        _menuRename.Enabled = hasSelection && _canEdit;
        _menuDelete.Enabled = hasSelection && _canEdit;
        _uploadButton.Enabled = _canEdit && !busy;
        _newFolderButton.Enabled = _canEdit && !busy;
        _buttonBusyState();
    }

    private void _buttonBusyState()
    {
        _uploadButton.Text = _uploading ? "上传中…" : "上传文件";
        _downloadButton.Text = _downloading ? "下载中…" : "下载";
    }

    private async Task OpenSelectedAsync()
    {
        var item = SelectedItem;
        if (item == null) return;
        if (item.IsDir)
        {
            await ChangeDirectoryAsync(item.Path);
        }
        else
        {
            await DownloadSelectedAsync();
        }
    }

    private async Task CreateFolderAsync()
    {
        if (!_canEdit || _uploading || _downloading) return;
        var name = InputDialog.Show(this, "新建文件夹", "文件夹名称", "");
        if (string.IsNullOrWhiteSpace(name)) return;
        try
        {
            await _api.CreateNetdiskFolderAsync(_currentDir, name!.Trim());
            await LoadAsync();
            SetStatus($"已创建文件夹「{name.Trim()}」", false, true);
        }
        catch (UnauthorizedException) { _onUnauthorized(); }
        catch (Exception ex) { HandleError(ex); }
    }

    private async Task RenameSelectedAsync()
    {
        var item = SelectedItem;
        if (item == null || !_canEdit || _uploading || _downloading) return;
        var name = InputDialog.Show(this, "重命名", "新名称", item.Name);
        if (string.IsNullOrWhiteSpace(name) || name!.Trim() == item.Name) return;
        try
        {
            await _api.RenameNetdiskAsync(item.Path, name.Trim());
            await LoadAsync();
            SetStatus($"已重命名为「{name.Trim()}」", false, true);
        }
        catch (UnauthorizedException) { _onUnauthorized(); }
        catch (Exception ex) { HandleError(ex); }
    }

    private async Task DeleteSelectedAsync()
    {
        var item = SelectedItem;
        if (item == null || !_canEdit || _uploading || _downloading) return;
        var message = item.IsDir
            ? $"确定删除文件夹「{item.Name}」吗？\n文件夹内的所有内容会一并删除，且无法恢复。"
            : $"确定删除文件「{item.Name}」吗？删除后无法恢复。";
        if (MessageBox.Show(this, message, "个人工作台", MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes) return;
        try
        {
            await _api.DeleteNetdiskAsync(new[] { item.Path });
            await LoadAsync();
            SetStatus($"已删除「{item.Name}」", false, true);
        }
        catch (UnauthorizedException) { _onUnauthorized(); }
        catch (Exception ex) { HandleError(ex); }
    }

    private async Task UploadAsync()
    {
        if (!_canEdit || _uploading || _downloading) return;
        using var dialog = new OpenFileDialog
        {
            Title = "选择要上传到网盘的文件",
            Multiselect = true,
            CheckFileExists = true,
            Filter = "所有文件 (*.*)|*.*",
        };
        if (dialog.ShowDialog(this) != DialogResult.OK) return;
        var files = dialog.FileNames;
        if (files.Length == 0) return;
        _uploading = true;
        UpdateActions();
        var ok = 0;
        var failed = 0;
        string? firstError = null;
        try
        {
            for (var i = 0; i < files.Length; i++)
            {
                var path = files[i];
                var name = Path.GetFileName(path);
                _status.ForeColor = Theme.Muted;
                _status.Text = $"正在上传 {i + 1}/{files.Length}：{name}";
                var progress = new Progress<UploadProgress>(p =>
                {
                    if (IsDisposed) return;
                    var pct = p.Percent is { } value ? $" {Math.Round(value):0}%" : "";
                    _status.ForeColor = Theme.Muted;
                    _status.Text = $"正在上传 {i + 1}/{files.Length}：{name}{pct}（{FormatSize(p.BytesSent)} / {(p.TotalBytes is { } total ? FormatSize(total) : "?")}）";
                });
                try
                {
                    await _api.UploadNetdiskFileAsync(_currentDir, path, progress);
                    ok++;
                }
                catch (UnauthorizedException)
                {
                    _onUnauthorized();
                    return;
                }
                catch (Exception ex)
                {
                    failed++;
                    if (firstError == null) firstError = $"{name}：{ex.Message}";
                }
            }
        }
        finally
        {
            _uploading = false;
            if (!IsDisposed) UpdateActions();
        }
        if (ok > 0) await LoadAsync();
        if (failed == 0)
        {
            SetStatus($"已上传 {ok} 个文件", false, true);
        }
        else
        {
            SetStatus($"上传完成：成功 {ok} 个，失败 {failed} 个{DifficultyHint(firstError)}", true);
        }
    }

    private static string DifficultyHint(string? firstError) =>
        string.IsNullOrWhiteSpace(firstError) ? "" : $"（{firstError}）";

    private async Task DownloadSelectedAsync()
    {
        var item = SelectedItem;
        if (item == null || item.IsDir || _uploading || _downloading) return;
        using var dialog = new SaveFileDialog
        {
            Title = "保存到本地",
            FileName = item.Name,
            Filter = "所有文件 (*.*)|*.*",
            OverwritePrompt = true,
        };
        if (dialog.ShowDialog(this) != DialogResult.OK) return;
        var target = dialog.FileName;
        _downloading = true;
        UpdateActions();
        _status.ForeColor = Theme.Muted;
        _status.Text = $"正在下载：{item.Name}";
        var progress = new Progress<DownloadProgress>(p =>
        {
            if (IsDisposed) return;
            var pct = p.Percent is { } value ? $" {Math.Round(value):0}%" : "";
            _status.ForeColor = Theme.Muted;
            _status.Text = $"正在下载：{item.Name}{pct}（{FormatSize(p.BytesReceived)} / {(p.TotalBytes is { } total ? FormatSize(total) : "?")}）";
        });
        try
        {
            var size = await _api.DownloadNetdiskToFileAsync(item.Path, target, progress);
            SetStatus($"已下载「{item.Name}」到 {target}（{FormatSize(size)}）", false, true);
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
            _downloading = false;
            if (!IsDisposed) UpdateActions();
        }
    }

    private void ShowMountDialog()
    {
        using var dialog = new NetdiskMountDialog(_mounts);
        dialog.ShowDialog(this);
        if (!IsDisposed)
        {
            var mounted = _mounts.MountedDrives;
            if (mounted.Count > 0)
            {
                SetStatus("已挂载：" + string.Join("、", mounted.Select(item => item.Drive)), false, true);
            }
        }
    }

    private void PaintNetdiskRow(RowPaintEventArgs e)
    {
        if (e.Item.Tag is not NetdiskItem item) return;
        var g = e.Graphics;
        var b = e.Bounds;
        g.SmoothingMode = SmoothingMode.AntiAlias;

        var iconRect = new Rectangle(b.X + 16, b.Y + 13, 36, 36);
        Theme.FillRounded(g, iconRect, 9f, item.IsDir ? Theme.GoldSoft : Theme.SurfaceAlt);
        TextRenderer.DrawText(
            g,
            item.IsDir ? Icons.Folder : Icons.Note,
            Theme.GlyphFont,
            iconRect,
            item.IsDir ? Theme.Gold : Theme.Muted,
            TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.SingleLine);

        var left = iconRect.Right + 14;
        var right = b.Right - 16;
        var titleRect = new Rectangle(left, b.Y + 10, Math.Max(40, right - left), 24);
        TextRenderer.DrawText(
            g,
            item.Name,
            Theme.SectionFont,
            titleRect,
            Theme.Text,
            TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.SingleLine);

        var meta = item.IsDir ? "文件夹" : FormatSize(item.Size);
        var time = FormatItemTime(item);
        if (!string.IsNullOrWhiteSpace(time)) meta += " · " + time;
        var metaRect = new Rectangle(left, b.Y + 35, Math.Max(40, right - left), 20);
        TextRenderer.DrawText(
            g,
            meta,
            Theme.SmallFont,
            metaRect,
            Theme.Muted,
            TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.SingleLine);
    }

    private static string FormatSize(long bytes)
    {
        if (bytes < 1024) return $"{Math.Max(0, bytes)} B";
        if (bytes < 1024 * 1024) return $"{bytes / 1024.0:0.0} KB";
        if (bytes < 1024L * 1024 * 1024) return $"{bytes / 1024.0 / 1024.0:0.0} MB";
        return $"{bytes / 1024.0 / 1024.0 / 1024.0:0.00} GB";
    }

    private static string FormatItemTime(NetdiskItem item)
    {
        if (!string.IsNullOrWhiteSpace(item.UpdateTime)) return item.UpdateTime!.Trim();
        if (item.MTime is { } mtime && mtime > 0)
        {
            try
            {
                return DateTimeOffset.FromUnixTimeMilliseconds(mtime).ToLocalTime().ToString("yyyy-MM-dd HH:mm");
            }
            catch
            {
                return "";
            }
        }
        return "";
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
        if (ex is AggregateException agg && agg.InnerException != null) ex = agg.InnerException;
        SetStatus(ex.Message, true);
    }

    protected override bool ProcessCmdKey(ref Message msg, Keys keyData)
    {
        if (keyData == Keys.F5)
        {
            _ = LoadAsync();
            return true;
        }
        if (keyData == Keys.Back && _currentDir.Length > 0)
        {
            _ = NavigateUpAsync();
            return true;
        }
        if (keyData == Keys.Enter && _list.Focused)
        {
            _ = OpenSelectedAsync();
            return true;
        }
        if (keyData == Keys.Delete && _canEdit && _list.Focused)
        {
            _ = DeleteSelectedAsync();
            return true;
        }
        return base.ProcessCmdKey(ref msg, keyData);
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            DisposeSpecialControl();
            _statusTimer.Dispose();
            _menu.Dispose();
        }
        base.Dispose(disposing);
    }
}

internal static class InputDialog
{
    public static string? Show(IWin32Window owner, string title, string label, string initial)
    {
        using var form = new Form
        {
            Text = title,
            StartPosition = FormStartPosition.CenterParent,
            FormBorderStyle = FormBorderStyle.FixedDialog,
            MinimizeBox = false,
            MaximizeBox = false,
            ShowInTaskbar = false,
            ClientSize = new Size(380, 148),
            BackColor = Theme.Background,
        };
        var caption = new Label
        {
            Text = label,
            ForeColor = Theme.Text,
            Font = Theme.BaseFont,
            AutoSize = true,
            Location = new Point(20, 18),
            BackColor = Color.Transparent,
        };
        var input = Theme.CreateTextBox();
        input.Text = initial ?? "";
        input.Location = new Point(20, 48);
        input.Size = new Size(340, 32);
        input.SelectAll();
        var ok = Theme.CreateButton("确定", ButtonKind.Primary);
        ok.AutoSize = false;
        ok.Size = new Size(88, 34);
        ok.Location = new Point(272, 98);
        var cancel = Theme.CreateButton("取消", ButtonKind.Secondary);
        cancel.AutoSize = false;
        cancel.Size = new Size(80, 34);
        cancel.Location = new Point(184, 98);
        ok.Click += (_, _) =>
        {
            if (string.IsNullOrWhiteSpace(input.Text))
            {
                MessageBox.Show(form, "名称不能为空", title, MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            form.DialogResult = DialogResult.OK;
        };
        cancel.Click += (_, _) => form.DialogResult = DialogResult.Cancel;
        form.AcceptButton = ok;
        form.CancelButton = cancel;
        form.Controls.AddRange(new Control[] { caption, input, ok, cancel });
        return form.ShowDialog(owner) == DialogResult.OK ? input.Text.Trim() : null;
    }
}

internal sealed class NetdiskMountDialog : Form
{
    private readonly NetdiskMountManager _mounts;
    private readonly ComboBox _driveBox;
    private readonly ListBox _mountedList;
    private readonly Label _status;
    private readonly Button _mountButton;
    private readonly Button _unmountButton;

    public NetdiskMountDialog(NetdiskMountManager mounts)
    {
        _mounts = mounts;
        Text = "挂载网盘";
        StartPosition = FormStartPosition.CenterParent;
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MinimizeBox = false;
        MaximizeBox = false;
        ShowInTaskbar = false;
        ClientSize = new Size(470, 388);
        BackColor = Theme.Background;

        var intro = new Label
        {
            Text = "将工作台百度网盘目录挂载为本地盘符，可在资源管理器中像本地磁盘一样浏览、复制和保存文件。",
            ForeColor = Theme.Muted,
            Font = Theme.BaseFont,
            Location = new Point(20, 16),
            Size = new Size(430, 42),
            BackColor = Color.Transparent,
        };
        var driveLabel = new Label
        {
            Text = "盘符",
            ForeColor = Theme.Text,
            Font = Theme.BaseFont,
            AutoSize = true,
            Location = new Point(20, 74),
            BackColor = Color.Transparent,
        };
        _driveBox = Theme.CreateComboBox();
        _driveBox.DropDownStyle = ComboBoxStyle.DropDownList;
        _driveBox.Location = new Point(72, 70);
        _driveBox.Size = new Size(92, 30);
        _mountButton = Theme.CreateButton("挂载", ButtonKind.Primary);
        _mountButton.AutoSize = false;
        _mountButton.Size = new Size(88, 34);
        _mountButton.Location = new Point(176, 68);
        _mountButton.Click += (_, _) => MountSelected();
        var refreshButton = Theme.CreateButton("刷新盘符", ButtonKind.Secondary);
        refreshButton.AutoSize = false;
        refreshButton.Size = new Size(90, 34);
        refreshButton.Location = new Point(270, 68);
        refreshButton.Click += (_, _) => RefreshDrives();

        var mountedLabel = new Label
        {
            Text = "已挂载盘符",
            ForeColor = Theme.Text,
            Font = Theme.BaseFont,
            AutoSize = true,
            Location = new Point(20, 118),
            BackColor = Color.Transparent,
        };
        _mountedList = new ListBox
        {
            Location = new Point(20, 146),
            Size = new Size(340, 150),
            Font = Theme.BaseFont,
            BackColor = Theme.Surface,
            ForeColor = Theme.Text,
            BorderStyle = BorderStyle.FixedSingle,
            IntegralHeight = false,
        };
        _unmountButton = Theme.CreateButton("卸载所选", ButtonKind.DangerGhost);
        _unmountButton.AutoSize = false;
        _unmountButton.Size = new Size(94, 34);
        _unmountButton.Location = new Point(370, 146);
        _unmountButton.Click += (_, _) => UnmountSelected();
        _status = new Label
        {
            ForeColor = Theme.Muted,
            Font = Theme.SmallFont,
            Location = new Point(20, 310),
            Size = new Size(430, 44),
            BackColor = Color.Transparent,
            AutoEllipsis = true,
        };
        var helpButton = Theme.CreateButton("没有 WinFsp？打开安装页", ButtonKind.Secondary);
        helpButton.AutoSize = false;
        helpButton.Size = new Size(188, 34);
        helpButton.Location = new Point(20, 346);
        helpButton.Click += (_, _) =>
        {
            try { Process.Start(new ProcessStartInfo("https://winfsp.dev/rel/") { UseShellExecute = true }); } catch { }
        };
        var closeButton = Theme.CreateButton("关闭", ButtonKind.Secondary);
        closeButton.AutoSize = false;
        closeButton.Size = new Size(80, 34);
        closeButton.Location = new Point(370, 346);
        closeButton.Click += (_, _) => Close();

        Controls.AddRange(new Control[]
        {
            intro, driveLabel, _driveBox, _mountButton, refreshButton, mountedLabel, _mountedList, _unmountButton,
            _status, helpButton, closeButton,
        });
        AcceptButton = _mountButton;
        CancelButton = closeButton;
        Shown += (_, _) => RefreshDrives();
    }

    private void RefreshDrives()
    {
        _driveBox.Items.Clear();
        foreach (var letter in NetdiskMountManager.AvailableDriveLetters())
        {
            _driveBox.Items.Add(letter);
        }
        if (_driveBox.Items.Count > 0) _driveBox.SelectedIndex = 0;
        RefreshMounted();
        if (!NetdiskMountManager.IsWinFspInstalled)
        {
            _status.ForeColor = Theme.Danger;
            _status.Text = "未检测到 WinFsp 驱动，请先安装 WinFsp（https://winfsp.dev/rel/）后重试。";
        }
        else if (_driveBox.Items.Count == 0)
        {
            _status.ForeColor = Theme.Muted;
            _status.Text = "没有可用的盘符。";
        }
        else
        {
            _status.ForeColor = Theme.Muted;
            _status.Text = "选择盘符后点击「挂载」。";
        }
    }

    private void RefreshMounted()
    {
        _mountedList.Items.Clear();
        foreach (var mounted in _mounts.MountedDrives)
        {
            _mountedList.Items.Add(mounted.Drive);
        }
        _unmountButton.Enabled = _mountedList.Items.Count > 0;
    }

    private void MountSelected()
    {
        if (_driveBox.SelectedItem is not string drive)
        {
            _status.ForeColor = Theme.Danger;
            _status.Text = "没有可用盘符，请先卸载磁盘或释放盘符。";
            return;
        }
        try
        {
            _mountButton.Enabled = false;
            var mountPoint = _mounts.Mount(drive);
            _status.ForeColor = Theme.Primary;
            _status.Text = $"已挂载到 {mountPoint}，可在资源管理器中打开。";
            RefreshDrives();
        }
        catch (Exception ex)
        {
            _status.ForeColor = Theme.Danger;
            _status.Text = ex.Message;
        }
        finally
        {
            if (!IsDisposed) _mountButton.Enabled = true;
        }
    }

    private void UnmountSelected()
    {
        if (_mountedList.SelectedItem is not string drive) return;
        try
        {
            _mounts.Unmount(drive);
            _status.ForeColor = Theme.Muted;
            _status.Text = $"已卸载 {drive}";
            RefreshDrives();
        }
        catch (Exception ex)
        {
            _status.ForeColor = Theme.Danger;
            _status.Text = ex.Message;
        }
    }
}
