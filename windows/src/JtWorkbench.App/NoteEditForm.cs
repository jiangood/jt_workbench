using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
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
    private readonly TabControl _tabs;
    private readonly Button _saveButton;
    private readonly Label _status;
    private List<NoteFolder> _folders = new();

    public bool Unauthorized { get; private set; }

    public NoteEditForm(JtApiClient api, NoteItem? note, string? password, bool encrypted)
    {
        _api = api;
        _note = note;
        _originalPassword = password;
        _wasEncrypted = encrypted || (note?.Encrypted ?? false);
        Theme.ApplyForm(this);
        Text = note == null ? "新建笔记" : "编辑笔记";
        StartPosition = FormStartPosition.CenterParent;
        Width = 940;
        Height = 720;
        MinimumSize = new Size(740, 540);

        var titleLabel = new Label { Text = "标题", AutoSize = true };
        _title = Theme.CreateTextBox();
        _title.Width = 470;
        _title.Font = new Font("Microsoft YaHei UI", 11f);
        _title.Text = note?.Title ?? "";

        var folderLabel = new Label { Text = "文件夹", AutoSize = true, };
        _folder = new ComboBox
        {
            DropDownStyle = ComboBoxStyle.DropDownList,
            Width = 170,
            Font = Theme.BaseFont,
        };

        var insertImage = Theme.CreateButton("插入图片");
        insertImage.Click += async (_, _) => await InsertImageAsync();
        var top = new FlowLayoutPanel
        {
            Dock = DockStyle.Top,
            Height = 46,
            Padding = new Padding(12, 8, 12, 4),
            BackColor = Theme.Background,
            WrapContents = false,
        };
        top.Controls.AddRange(new Control[] { titleLabel, _title, folderLabel, _folder, insertImage });

        _encryptBox = new CheckBox
        {
            Text = "加密笔记",
            AutoSize = true,
            Checked = _wasEncrypted,
        };
        _encryptBox.CheckedChanged += (_, _) => UpdateSecurityControls();
        _passwordBox = Theme.CreateTextBox();
        _passwordBox.Width = 180;
        _passwordBox.UseSystemPasswordChar = true;
        _passwordBox.Text = password ?? "";
        if (_wasEncrypted)
        {
            _passwordBox.ReadOnly = true;
            _passwordBox.TabStop = false;
        }
        var passwordLabel = new Label { Text = "密码", AutoSize = true, Margin = new Padding(8, 8, 0, 0) };
        var exportButton = Theme.CreateButton("导出 Markdown");
        exportButton.Click += (_, _) => ExportMarkdown();
        var securityBar = new FlowLayoutPanel
        {
            Dock = DockStyle.Top,
            Height = 42,
            Padding = new Padding(12, 4, 12, 2),
            BackColor = Theme.Background,
            WrapContents = false,
        };
        securityBar.Controls.AddRange(new Control[] { _encryptBox, passwordLabel, _passwordBox, exportButton });
        UpdateSecurityControls();

        var header = new Panel
        {
            Dock = DockStyle.Top,
            Height = 88,
            BackColor = Theme.Background,
        };
        header.Controls.Add(securityBar);
        header.Controls.Add(top);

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
            BorderStyle = BorderStyle.FixedSingle,
            Text = note?.Content ?? "",
        };

        _preview = new HtmlPanel
        {
            Dock = DockStyle.Fill,
            BackColor = Theme.Surface,
            BaseStylesheet = "body{font-family:'Microsoft YaHei',sans-serif;font-size:15px;line-height:1.7;padding:16px;color:#1e2420}" +
                             "h1,h2,h3{color:#1f3d2e} code{background:#eef1ec;padding:1px 4px}" +
                             "pre{background:#f1f3ef;padding:12px;border-radius:6px;overflow:auto}" +
                             "table{border-collapse:collapse} td,th{border:1px solid #d8d5cb;padding:4px 8px}" +
                             "blockquote{border-left:4px solid #2f6b4f;margin-left:0;padding-left:12px;color:#4a514b}",
        };

        var editTab = new TabPage("编辑");
        editTab.Controls.Add(_body);
        var previewTab = new TabPage("预览");
        previewTab.Controls.Add(_preview);
        _tabs = new TabControl { Dock = DockStyle.Fill };
        _tabs.TabPages.Add(editTab);
        _tabs.TabPages.Add(previewTab);
        _tabs.SelectedIndexChanged += (_, _) => { if (_tabs.SelectedIndex == 1) UpdatePreview(); };

        _status = new Label
        {
            Dock = DockStyle.Bottom,
            Height = 26,
            ForeColor = Theme.Muted,
            TextAlign = ContentAlignment.MiddleLeft,
            Padding = new Padding(12, 0, 0, 0),
        };

        var footer = new FlowLayoutPanel
        {
            Dock = DockStyle.Bottom,
            Height = 46,
            FlowDirection = FlowDirection.RightToLeft,
            Padding = new Padding(12, 8, 12, 6),
            BackColor = Theme.Background,
        };
        var cancel = Theme.CreateButton("取消");
        cancel.DialogResult = DialogResult.Cancel;
        _saveButton = Theme.CreateButton("保存", true);
        _saveButton.Click += async (_, _) => await SaveAsync();
        footer.Controls.AddRange(new Control[] { _saveButton, cancel });

        Controls.Add(_tabs);
        Controls.Add(footer);
        Controls.Add(_status);
        Controls.Add(header);

        Load += async (_, _) => await LoadFoldersAsync();
    }

    private void UpdateSecurityControls()
    {
        var on = _encryptBox.Checked;
        _passwordBox.Visible = on;
        if (!_wasEncrypted)
        {
            _passwordBox.ReadOnly = false;
            _passwordBox.TabStop = true;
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
        _folder.Items.Clear();
        _folder.Items.Add(new FolderChoice(null, "未分类"));
        foreach (var folder in _folders) _folder.Items.Add(new FolderChoice(folder.Id, folder.Name));
        var targetId = _note?.FolderId;
        for (var i = 0; i < _folder.Items.Count; i++)
        {
            if (((FolderChoice)_folder.Items[i]).Id == targetId)
            {
                _folder.SelectedIndex = i;
                break;
            }
        }
        if (_folder.SelectedIndex < 0 && _folder.Items.Count > 0) _folder.SelectedIndex = 0;
    }

    private void UpdatePreview()
    {
        var html = Markdown.ToHtml(_body.Text ?? "", Pipeline);
        _preview.Text = "<html><body>" + html + "</body></html>";
    }

    private void ExportMarkdown()
    {
        using var dialog = new SaveFileDialog
        {
            Title = "导出 Markdown",
            Filter = "Markdown 文件 (*.md)|*.md",
            FileName = (string.IsNullOrWhiteSpace(_title.Text) ? "无标题笔记" : _title.Text.Trim()) + ".md",
        };
        if (dialog.ShowDialog(this) != DialogResult.OK) return;
        try
        {
            File.WriteAllText(dialog.FileName, _body.Text ?? "", new UTF8Encoding(false));
            _status.Text = "已导出 Markdown";
        }
        catch (Exception ex)
        {
            MessageBox.Show(this, "导出失败：" + ex.Message, "个人工作台", MessageBoxButtons.OK, MessageBoxIcon.Warning);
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
            _body.Focus();
            _status.Text = "图片已插入";
        }
        catch (Exception ex)
        {
            HandleError(ex);
        }
    }

    private async Task SaveAsync()
    {
        var targetEncrypted = _encryptBox.Checked;
        var newPassword = _passwordBox.Text;
        if (targetEncrypted && !_wasEncrypted && newPassword.Trim().Length < 4)
        {
            _status.Text = "加密密码至少 4 位";
            return;
        }
        if (targetEncrypted && _wasEncrypted && string.IsNullOrEmpty(_originalPassword))
        {
            _status.Text = "缺少原笔记密码";
            return;
        }
        var passwordToSend = _wasEncrypted ? _originalPassword : (targetEncrypted ? newPassword : null);
        _saveButton.Enabled = false;
        _status.Text = "保存中…";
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
            DialogResult = DialogResult.OK;
            Close();
        }
        catch (Exception ex)
        {
            HandleError(ex);
        }
        finally
        {
            _saveButton.Enabled = true;
        }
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
