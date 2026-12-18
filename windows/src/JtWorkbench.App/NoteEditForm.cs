using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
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
    private readonly string? _password;
    private readonly bool _encrypted;
    private readonly TextBox _title;
    private readonly ComboBox _folder;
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
        _password = password;
        _encrypted = encrypted || (note?.Encrypted ?? false);
        Theme.ApplyForm(this);
        Text = note == null ? "新建笔记" : "编辑笔记";
        StartPosition = FormStartPosition.CenterParent;
        Width = 920;
        Height = 700;
        MinimumSize = new Size(720, 520);

        var titleLabel = new Label { Text = "标题", AutoSize = true, Location = new Point(16, 16) };
        _title = Theme.CreateTextBox();
        _title.Location = new Point(64, 12);
        _title.Width = 560;
        _title.Font = new Font("Microsoft YaHei UI", 11f);
        _title.Text = note?.Title ?? "";

        var folderLabel = new Label { Text = "文件夹", AutoSize = true, Location = new Point(640, 16) };
        _folder = new ComboBox
        {
            DropDownStyle = ComboBoxStyle.DropDownList,
            Location = new Point(700, 12),
            Width = 180,
            Font = Theme.BaseFont,
        };

        var insertImage = Theme.CreateButton("插入图片");
        insertImage.Click += async (_, _) => await InsertImageAsync();
        var top = new FlowLayoutPanel
        {
            Dock = DockStyle.Top,
            Height = 48,
            Padding = new Padding(12, 8, 12, 4),
            BackColor = Theme.Background,
            WrapContents = false,
        };
        top.Controls.AddRange(new Control[] { titleLabel, _title, folderLabel, _folder, insertImage });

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
        Controls.Add(top);

        Load += async (_, _) => await LoadFoldersAsync();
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
        _saveButton.Enabled = false;
        _status.Text = "保存中…";
        try
        {
            var folderId = (_folder.SelectedItem as FolderChoice)?.Id;
            var saved = await _api.SaveNoteAsync(
                _note?.Id,
                _title.Text,
                _body.Text,
                folderId,
                _encrypted,
                _encrypted ? _password : null);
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
