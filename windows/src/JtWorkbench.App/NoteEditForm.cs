using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading.Tasks;
using System.Windows.Forms;
using JtWorkbench.Core;
using Markdig;
using TheArtOfDev.HtmlRenderer.WinForms;

namespace JtWorkbench.App;

internal sealed class NoteEditForm : Form
{
    private static readonly MarkdownPipeline Pipeline = new MarkdownPipelineBuilder().UseAdvancedExtensions().Build();

    private readonly JtApiClient _api;
    private readonly NoteItem? _note;
    private readonly string? _originalPassword;
    private readonly bool _wasEncrypted;
    private readonly TextBox _title;
    private readonly ComboBox _folder;
    private readonly CheckBox _encryptBox;
    private readonly TextBox _passwordBox;
    private readonly TextBox _body;
    private readonly HtmlPanel _preview;
    private readonly Panel _editorHost;
    private readonly Panel _previewHost;
    private readonly SegmentedControl _modeSwitch;
    private readonly Button _saveButton;
    private readonly Button _insertImageButton;
    private readonly Label _status;
    private readonly Label _countLabel;
    private readonly string _initialTitle;
    private readonly string _initialBody;
    private readonly bool _initialEncrypted;
    private readonly string? _initialFolderId;
    private List<NoteFolder> _folders = new();
    private bool _saved;
    private bool _forceClose;
    private bool _saving;

    public bool Unauthorized { get; private set; }

    public NoteEditForm(JtApiClient api, NoteItem? note, string? password, bool encrypted)
    {
        _api = api;
        _note = note;
        _originalPassword = password;
        _wasEncrypted = encrypted || (note?.Encrypted ?? false);
        _initialTitle = note?.Title ?? "";
        _initialBody = note?.Content ?? "";
        _initialEncrypted = _wasEncrypted;
        _initialFolderId = note?.FolderId;

        Theme.ApplyForm(this);
        Text = note == null ? "新建笔记" : "编辑笔记";
        StartPosition = FormStartPosition.CenterParent;
        Width = 980;
        Height = 760;
        MinimumSize = new Size(860, 600);
        DoubleBuffered = true;

        // ---- 顶部：标题 + 元信息 ----
        var header = new Panel
        {
            Dock = DockStyle.Top,
            Height = 112,
            BackColor = Theme.Background,
            Padding = new Padding(22, 14, 22, 8),
        };
        header.Paint += (_, e) =>
        {
            using var pen = new Pen(Theme.Border, 1f);
            e.Graphics.DrawLine(pen, 0, header.Height - 1, header.Width, header.Height - 1);
        };

        _title = Theme.CreateTextBox("标题（可选）");
        _title.Font = new Font(Theme.UiFontFamily, 13.5f, FontStyle.Bold);
        _title.BackColor = Theme.Surface;
        _title.Dock = DockStyle.Top;
        _title.Text = _initialTitle;
        _title.AccessibleName = "笔记标题";

        var metaBar = new FlowLayoutPanel
        {
            Dock = DockStyle.Top,
            Height = 46,
            FlowDirection = FlowDirection.LeftToRight,
            WrapContents = false,
            BackColor = Theme.Background,
            Padding = new Padding(0, 6, 0, 0),
        };
        var folderLabel = new Label
        {
            Text = "文件夹",
            AutoSize = true,
            ForeColor = Theme.Muted,
            Font = Theme.BaseFont,
            Margin = new Padding(0, 9, 6, 0),
        };
        _folder = Theme.CreateComboBox();
        _folder.Width = 170;
        _folder.Margin = new Padding(0, 4, 16, 0);
        _folder.AccessibleName = "所属文件夹";

        _encryptBox = Theme.CreateCheckBox("加密笔记");
        _encryptBox.BackColor = Theme.Background;
        _encryptBox.Margin = new Padding(0, 9, 8, 0);
        _encryptBox.Checked = _wasEncrypted;
        _encryptBox.CheckedChanged += (_, _) => UpdateSecurityControls();
        _passwordBox = Theme.CreateTextBox("加密密码（至少 4 位）");
        _passwordBox.Width = 172;
        _passwordBox.UseSystemPasswordChar = true;
        _passwordBox.Margin = new Padding(0, 5, 16, 0);
        _passwordBox.Text = password ?? "";
        _passwordBox.AccessibleName = "笔记加密密码";
        if (_wasEncrypted)
        {
            _passwordBox.ReadOnly = true;
            _passwordBox.TabStop = false;
        }

        _insertImageButton = Theme.CreateButton("插入图片", ButtonKind.Secondary);
        _insertImageButton.AutoSize = false;
        _insertImageButton.Size = new Size(96, 34);
        _insertImageButton.Margin = new Padding(0, 3, 8, 0);
        _insertImageButton.Click += async (_, _) => await InsertImageAsync();
        var exportButton = Theme.CreateButton("导出 Markdown", ButtonKind.Ghost);
        exportButton.AutoSize = false;
        exportButton.Size = new Size(122, 34);
        exportButton.Margin = new Padding(0, 3, 0, 0);
        exportButton.Click += (_, _) => ExportMarkdown();

        metaBar.Controls.AddRange(new Control[]
        {
            folderLabel, _folder, _encryptBox, _passwordBox, _insertImageButton, exportButton,
        });
        UpdateSecurityControls();
        header.Controls.Add(metaBar);
        header.Controls.Add(_title);

        // ---- 编辑 / 预览 卡片 ----
        var card = new CardPanel
        {
            Dock = DockStyle.Fill,
            Padding = new Padding(10),
            CornerRadius = 12,
        };

        _modeSwitch = new SegmentedControl
        {
            Items = new[] { "编辑", "预览" },
            Location = new Point(2, 6),
            Size = new Size(156, 32),
            BackColor = Theme.Surface,
            AccessibleName = "编辑或预览",
        };
        var editorTop = new Panel
        {
            Dock = DockStyle.Top,
            Height = 44,
            BackColor = Theme.Surface,
        };
        editorTop.Controls.Add(_modeSwitch);

        _editorHost = new Panel
        {
            Dock = DockStyle.Fill,
            BackColor = Theme.Surface,
            Padding = new Padding(8, 6, 6, 8),
        };
        _body = new TextBox
        {
            Multiline = true,
            ScrollBars = ScrollBars.Vertical,
            AcceptsReturn = true,
            AcceptsTab = true,
            Dock = DockStyle.Fill,
            Font = Theme.EditorFont,
            BackColor = Theme.Surface,
            ForeColor = Theme.Text,
            BorderStyle = BorderStyle.None,
            Text = _initialBody,
            AccessibleName = "笔记正文",
        };
        _body.TextChanged += (_, _) => UpdateCount();
        _editorHost.Controls.Add(_body);

        _previewHost = new Panel
        {
            Dock = DockStyle.Fill,
            BackColor = Theme.Surface,
            Padding = new Padding(2),
            Visible = false,
        };
        _preview = new HtmlPanel
        {
            Dock = DockStyle.Fill,
            BackColor = Theme.Surface,
            BaseStylesheet =
                "body{font-family:'Microsoft YaHei UI','Microsoft YaHei',sans-serif;font-size:15px;line-height:1.75;" +
                "padding:18px 26px;color:#1E2420;background:#FFFDF8}" +
                "h1,h2,h3{color:#1F3D2E;line-height:1.45} a{color:#2F6B4F}" +
                "code{background:#EEF1EC;padding:1px 5px;border-radius:4px;font-family:Consolas,monospace}" +
                "pre{background:#F3F1EA;padding:12px 14px;border-radius:8px;overflow:auto}" +
                "table{border-collapse:collapse} td,th{border:1px solid #D8D5CB;padding:5px 10px}" +
                "blockquote{border-left:4px solid #2F6B4F;margin:12px 0;padding:2px 0 2px 14px;color:#4A514B}" +
                "img{max-width:100%}",
        };
        _previewHost.Controls.Add(_preview);

        _modeSwitch.SelectedIndexChanged += (_, _) => ApplyMode();
        card.Controls.Add(_editorHost);
        card.Controls.Add(_previewHost);
        card.Controls.Add(editorTop);

        // ---- 底部：状态 + 操作 ----
        var footer = new Panel
        {
            Dock = DockStyle.Bottom,
            Height = 64,
            BackColor = Theme.Background,
        };
        _status = new Label
        {
            AutoSize = false,
            Location = new Point(22, 12),
            Size = new Size(Math.Max(120, ClientSize.Width - 420), 38),
            Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right,
            ForeColor = Theme.Muted,
            TextAlign = ContentAlignment.MiddleLeft,
            AutoEllipsis = true,
            BackColor = Color.Transparent,
            Text = "Ctrl+S 保存",
        };
        _countLabel = new Label
        {
            AutoSize = false,
            Size = new Size(110, 36),
            ForeColor = Theme.Subtle,
            Font = Theme.SmallFont,
            TextAlign = ContentAlignment.MiddleRight,
            Anchor = AnchorStyles.Top | AnchorStyles.Right,
            BackColor = Color.Transparent,
        };
        _saveButton = Theme.CreateButton("保存", ButtonKind.Primary);
        _saveButton.AutoSize = false;
        _saveButton.Size = new Size(98, 36);
        _saveButton.Location = new Point(ClientSize.Width - 22 - 98, 12);
        _saveButton.Anchor = AnchorStyles.Top | AnchorStyles.Right;
        _saveButton.Click += async (_, _) => await SaveAsync();
        var cancel = Theme.CreateButton("取消", ButtonKind.Secondary);
        cancel.AutoSize = false;
        cancel.Size = new Size(88, 36);
        cancel.Location = new Point(_saveButton.Left - 10 - 88, 12);
        cancel.Anchor = AnchorStyles.Top | AnchorStyles.Right;
        cancel.DialogResult = DialogResult.Cancel;
        _countLabel.Location = new Point(cancel.Left - 12 - 110, 12);
        footer.Controls.AddRange(new Control[] { _status, _countLabel, _saveButton, cancel });

        AcceptButton = _saveButton;
        CancelButton = cancel;

        Controls.Add(card);
        Controls.Add(footer);
        Controls.Add(header);

        Load += async (_, _) => await LoadFoldersAsync();
        FormClosing += OnFormClosing;
        UpdateCount();
    }

    protected override bool ProcessCmdKey(ref Message msg, Keys keyData)
    {
        if (keyData == (Keys.Control | Keys.S))
        {
            _ = SaveAsync();
            return true;
        }
        return base.ProcessCmdKey(ref msg, keyData);
    }

    private void ApplyMode()
    {
        var preview = _modeSwitch.SelectedIndex == 1;
        if (preview) UpdatePreview();
        _previewHost.Visible = preview;
        _editorHost.Visible = !preview;
        if (!preview) _body.Focus();
    }

    private void UpdateCount()
    {
        if (_countLabel == null) return;
        _countLabel.Text = $"{_body.Text?.Length ?? 0} 字";
    }

    private void UpdateSecurityControls()
    {
        var on = _encryptBox.Checked;
        _passwordBox.Visible = on;
        if (!_wasEncrypted)
        {
            _passwordBox.ReadOnly = false;
            _passwordBox.TabStop = on;
        }
    }

    private async Task LoadFoldersAsync()
    {
        try
        {
            _folders = await _api.GetNoteFoldersAsync();
        }
        catch (Exception ex)
        {
            HandleError(ex);
            return;
        }
        if (IsDisposed) return;
        _folder.Items.Clear();
        _folder.Items.Add(new FolderChoice(null, "未分类"));
        foreach (var folder in _folders) _folder.Items.Add(new FolderChoice(folder.Id, folder.Name));
        var targetId = _note?.FolderId;
        var selected = 0;
        for (var i = 0; i < _folder.Items.Count; i++)
        {
            if (((FolderChoice)_folder.Items[i]).Id == targetId)
            {
                selected = i;
                break;
            }
        }
        _folder.SelectedIndex = selected;
    }

    private void UpdatePreview()
    {
        var html = Markdown.ToHtml(_body.Text ?? "", Pipeline);
        _preview.Text = "<html><body>" + html + "</body></html>";
    }

    private void ExportMarkdown()
    {
        var rawName = string.IsNullOrWhiteSpace(_title.Text) ? "无标题笔记" : _title.Text.Trim();
        var invalid = Path.GetInvalidFileNameChars();
        var safeName = new string(rawName.Select(ch => invalid.Contains(ch) ? '_' : ch).ToArray());
        using var dialog = new SaveFileDialog
        {
            Title = "导出 Markdown",
            Filter = "Markdown 文件 (*.md)|*.md",
            FileName = safeName + ".md",
        };
        if (dialog.ShowDialog(this) != DialogResult.OK) return;
        try
        {
            File.WriteAllText(dialog.FileName, _body.Text ?? "", new UTF8Encoding(false));
            SetStatus("已导出 Markdown");
        }
        catch (Exception ex)
        {
            SetStatus("导出失败：" + ex.Message, true);
        }
    }

    private async Task InsertImageAsync()
    {
        using var dialog = new OpenFileDialog
        {
            Title = "选择图片",
            Filter = "图片文件 (*.png;*.jpg;*.jpeg;*.webp;*.gif)|*.png;*.jpg;*.jpeg;*.webp;*.gif",
            CheckFileExists = true,
        };
        if (dialog.ShowDialog(this) != DialogResult.OK) return;
        _insertImageButton.Enabled = false;
        SetStatus("正在上传图片…");
        try
        {
            var path = dialog.FileName;
            var ext = Path.GetExtension(path).ToLowerInvariant();
            var mime = ext switch
            {
                ".png" => "image/png",
                ".webp" => "image/webp",
                ".gif" => "image/gif",
                _ => "image/jpeg",
            };
            var bytes = await Task.Run(() => File.ReadAllBytes(path));
            var objectName = await _api.UploadImageAsync(Path.GetFileName(path), bytes, mime);
            var snippet = $"![{Path.GetFileNameWithoutExtension(path)}](/file/{objectName})";
            var start = _body.SelectionStart;
            var prefix = start > 0 && _body.Text.Length > 0 && _body.Text[start - 1] != '\n' ? "\n\n" : "";
            _body.Text = _body.Text.Insert(start, prefix + snippet + "\n");
            _body.SelectionStart = start + prefix.Length + snippet.Length + 1;
            if (_modeSwitch.SelectedIndex == 0) _body.Focus();
            SetStatus("图片已插入");
        }
        catch (Exception ex)
        {
            HandleError(ex);
        }
        finally
        {
            if (!IsDisposed) _insertImageButton.Enabled = true;
        }
    }

    private async Task SaveAsync()
    {
        if (_saving) return;
        var targetEncrypted = _encryptBox.Checked;
        var newPassword = _passwordBox.Text;
        if (targetEncrypted && !_wasEncrypted && newPassword.Trim().Length < 4)
        {
            SetStatus("加密密码至少 4 位", true);
            _passwordBox.Focus();
            return;
        }
        if (targetEncrypted && _wasEncrypted && string.IsNullOrEmpty(_originalPassword))
        {
            SetStatus("缺少原笔记密码", true);
            return;
        }
        var passwordToSend = _wasEncrypted ? _originalPassword : (targetEncrypted ? newPassword : null);
        _saving = true;
        _saveButton.Enabled = false;
        SetStatus("保存中…");
        try
        {
            var folderId = (_folder.SelectedItem as FolderChoice)?.Id;
            await _api.SaveNoteAsync(
                _note?.Id,
                _title.Text,
                _body.Text,
                folderId,
                targetEncrypted,
                passwordToSend);
            _saved = true;
            DialogResult = DialogResult.OK;
            Close();
        }
        catch (Exception ex)
        {
            HandleError(ex);
        }
        finally
        {
            _saving = false;
            if (!IsDisposed) _saveButton.Enabled = true;
        }
    }

    private bool IsDirty()
    {
        var folderId = (_folder.SelectedItem as FolderChoice)?.Id;
        return (_title.Text ?? "") != _initialTitle
               || (_body.Text ?? "") != _initialBody
               || folderId != _initialFolderId
               || _encryptBox.Checked != _initialEncrypted;
    }

    private void OnFormClosing(object? sender, FormClosingEventArgs e)
    {
        if (_saved || _forceClose || Unauthorized) return;
        if (e.CloseReason == CloseReason.ApplicationExitCall) return;
        if (!IsDirty()) return;
        var result = MessageBox.Show(this, "有未保存的修改，确定放弃吗？", "个人工作台",
            MessageBoxButtons.YesNo, MessageBoxIcon.Question);
        if (result == DialogResult.Yes) return;
        e.Cancel = true;
        DialogResult = DialogResult.None;
    }

    private void SetStatus(string message, bool error = false)
    {
        if (IsDisposed) return;
        _status.ForeColor = error ? Theme.Danger : Theme.Muted;
        _status.Text = message;
    }

    private void HandleError(Exception ex)
    {
        if (ex is UnauthorizedException)
        {
            Unauthorized = true;
            _forceClose = true;
            DialogResult = DialogResult.Abort;
            Close();
            return;
        }
        SetStatus(ex.Message, true);
    }

    private sealed class FolderChoice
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
}
