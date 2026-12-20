using System;
using System.Drawing;
using System.IO;
using System.Text;
using System.Threading.Tasks;
using System.Windows.Forms;
using JtWorkbench.Core;
using Newtonsoft.Json;

namespace JtWorkbench.App;

internal sealed class FolderSyncDialog : Form
{
    private readonly JtApiClient _api;
    private readonly Action _onUnauthorized;
    private readonly FolderSyncService _sync;
    private readonly string _initialRemoteDir;
    private readonly ComboBox _remoteBox;
    private readonly TextBox _localBox;
    private readonly Button _browseButton;
    private readonly Button _syncButton;
    private readonly Button _closeButton;
    private readonly Label _status;
    private readonly ProgressBar _progressBar;
    private bool _syncing;

    public FolderSyncDialog(JtApiClient api, Action onUnauthorized, string initialRemoteDir = "")
    {
        _api = api;
        _onUnauthorized = onUnauthorized;
        _sync = new FolderSyncService(api);
        _initialRemoteDir = (initialRemoteDir ?? "").Trim('/');
        Theme.StyleDialog(this, "文件夹同步", new Size(600, 430));

        var intro = new Label
        {
            Text = "将网盘文件夹单向同步到本地文件夹：以云端为准，下载新增或变更的文件，并删除本地多余文件与目录。本地修改会被云端版本覆盖。",
            ForeColor = Theme.Muted,
            Font = Theme.BaseFont,
            Location = new Point(20, 16),
            Size = new Size(560, 42),
            BackColor = Color.Transparent,
        };

        var remoteLabel = new Label
        {
            Text = "网盘文件夹",
            ForeColor = Theme.Text,
            Font = Theme.BaseFont,
            AutoSize = true,
            Location = new Point(20, 75),
            BackColor = Color.Transparent,
        };
        _remoteBox = Theme.CreateComboBox();
        _remoteBox.DropDownStyle = ComboBoxStyle.DropDown;
        _remoteBox.Location = new Point(112, 71);
        _remoteBox.Size = new Size(468, 30);
        Theme.Tips.SetToolTip(_remoteBox, "网盘中的目录路径，例如：音乐、书籍、文档/资料");

        var localLabel = new Label
        {
            Text = "本地文件夹",
            ForeColor = Theme.Text,
            Font = Theme.BaseFont,
            AutoSize = true,
            Location = new Point(20, 117),
            BackColor = Color.Transparent,
        };
        _localBox = Theme.CreateTextBox();
        _localBox.Location = new Point(112, 113);
        _localBox.Size = new Size(374, 32);
        _browseButton = Theme.CreateButton("浏览…", ButtonKind.Secondary);
        _browseButton.AutoSize = false;
        _browseButton.Location = new Point(494, 112);
        _browseButton.Size = new Size(86, 34);
        _browseButton.Click += (_, _) => BrowseLocalFolder();

        var tip = new Label
        {
            Text = "示例：网盘「音乐」→ 本地 Music\\JtWorkbench；同步只影响所选本地文件夹内的内容。",
            ForeColor = Theme.Subtle,
            Font = Theme.SmallFont,
            Location = new Point(112, 150),
            Size = new Size(468, 30),
            BackColor = Color.Transparent,
        };

        _status = new Label
        {
            Text = "选择网盘文件夹和本地文件夹后点击「开始同步」。",
            ForeColor = Theme.Muted,
            Font = Theme.BaseFont,
            Location = new Point(20, 192),
            Size = new Size(560, 134),
            BackColor = Color.Transparent,
            BorderStyle = BorderStyle.FixedSingle,
            Padding = new Padding(10),
        };

        _progressBar = new ProgressBar
        {
            Location = new Point(20, 336),
            Size = new Size(560, 12),
            Minimum = 0,
            Maximum = 100,
            Value = 0,
            Visible = false,
        };

        _syncButton = Theme.CreateButton("开始同步", ButtonKind.Primary);
        _syncButton.AutoSize = false;
        _syncButton.Location = new Point(376, 366);
        _syncButton.Size = new Size(112, 38);
        _syncButton.Click += async (_, _) => await SyncAsync();

        _closeButton = Theme.CreateButton("关闭", ButtonKind.Secondary);
        _closeButton.AutoSize = false;
        _closeButton.Location = new Point(500, 366);
        _closeButton.Size = new Size(80, 38);
        _closeButton.Click += (_, _) => Close();

        Controls.AddRange(new Control[]
        {
            intro, remoteLabel, _remoteBox, localLabel, _localBox, _browseButton, tip,
            _status, _progressBar, _syncButton, _closeButton,
        });
        CancelButton = _closeButton;
        FormClosing += (_, e) =>
        {
            if (_syncing) e.Cancel = true;
        };

        LoadLastSettings();
        Shown += async (_, _) => await LoadRemoteDirectorySuggestionsAsync();
    }

    private void BrowseLocalFolder()
    {
        using var dialog = new FolderBrowserDialog
        {
            Description = "选择本地同步文件夹（云端为准，本地多余文件会被删除）",
            ShowNewFolderButton = true,
            SelectedPath = Directory.Exists(_localBox.Text.Trim()) ? _localBox.Text.Trim() : "",
        };
        if (dialog.ShowDialog(this) == DialogResult.OK)
        {
            _localBox.Text = dialog.SelectedPath;
        }
    }

    private async Task LoadRemoteDirectorySuggestionsAsync()
    {
        try
        {
            var entries = await _api.GetNetdiskListAsync("");
            var current = _remoteBox.Text;
            _remoteBox.BeginUpdate();
            _remoteBox.Items.Clear();
            foreach (var entry in entries)
            {
                if (!entry.IsDir) continue;
                var name = string.IsNullOrWhiteSpace(entry.Name) ? entry.Path : entry.Name;
                if (!string.IsNullOrWhiteSpace(name)) _remoteBox.Items.Add(name);
            }
            _remoteBox.EndUpdate();
            if (string.IsNullOrWhiteSpace(current))
            {
                var defaultDir = _remoteBox.Items.Contains("音乐") ? "音乐" : "";
                if (!string.IsNullOrWhiteSpace(defaultDir)) _remoteBox.Text = defaultDir;
            }
            else
            {
                _remoteBox.Text = current;
            }
        }
        catch (UnauthorizedException)
        {
            _onUnauthorized();
            Close();
        }
        catch
        {
            /* 目录建议加载失败不影响手动输入 */
        }
    }

    private void LoadLastSettings()
    {
        var settings = LoadSettings();
        var remote = string.IsNullOrWhiteSpace(_initialRemoteDir) ? settings.RemoteDir : _initialRemoteDir;
        var local = settings.LocalDir;
        if (string.IsNullOrWhiteSpace(local))
        {
            var music = Environment.GetFolderPath(Environment.SpecialFolder.MyMusic);
            if (string.IsNullOrWhiteSpace(music)) music = Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments);
            if (!string.IsNullOrWhiteSpace(music)) local = Path.Combine(music, "JtWorkbench");
        }
        _remoteBox.Text = remote ?? "";
        _localBox.Text = local ?? "";
    }

    private void SaveLastSettings()
    {
        try
        {
            var path = SettingsPath();
            var dir = Path.GetDirectoryName(path);
            if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
            var json = JsonConvert.SerializeObject(new SyncSettings
            {
                RemoteDir = _remoteBox.Text.Trim(),
                LocalDir = _localBox.Text.Trim(),
            }, Formatting.Indented);
            File.WriteAllText(path, json, new UTF8Encoding(false));
        }
        catch
        {
            /* 记住上次目录失败不影响同步 */
        }
    }

    private static SyncSettings LoadSettings()
    {
        try
        {
            var path = SettingsPath();
            if (!File.Exists(path)) return new SyncSettings();
            return JsonConvert.DeserializeObject<SyncSettings>(File.ReadAllText(path, Encoding.UTF8)) ?? new SyncSettings();
        }
        catch
        {
            return new SyncSettings();
        }
    }

    private static string SettingsPath() => Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "JtWorkbench",
        "folder-sync-last.json");

    private async Task SyncAsync()
    {
        if (_syncing) return;
        var remote = (_remoteBox.Text ?? "").Trim().Replace('\\', '/').Trim('/');
        var local = (_localBox.Text ?? "").Trim().Trim('"');
        if (string.IsNullOrWhiteSpace(local))
        {
            MessageBox.Show(this, "请先选择本地同步文件夹。", "文件夹同步", MessageBoxButtons.OK, MessageBoxIcon.Information);
            return;
        }
        SaveLastSettings();
        SetBusy(true);
        _status.ForeColor = Theme.Muted;
        _status.Text = "正在扫描云端与本地文件夹差异…";
        _progressBar.Style = ProgressBarStyle.Marquee;
        _progressBar.Visible = true;
        try
        {
            var plan = await _sync.BuildPlanAsync(remote, local);
            if (!plan.HasChanges)
            {
                _progressBar.Visible = false;
                _status.ForeColor = Theme.Primary;
                _status.Text = $"已是最新：本地与云端一致，共 {plan.TotalRemoteFiles} 个文件。";
                return;
            }
            var confirm = BuildConfirmMessage(plan);
            if (MessageBox.Show(this, confirm, "确认文件夹同步", MessageBoxButtons.YesNo, MessageBoxIcon.Warning) != DialogResult.Yes)
            {
                _progressBar.Visible = false;
                _status.Text = "已取消同步。";
                return;
            }
            _status.Text = "开始同步…";
            _progressBar.Style = ProgressBarStyle.Continuous;
            _progressBar.Value = 0;
            var progress = new Progress<FolderSyncProgress>(p =>
            {
                if (IsDisposed) return;
                _status.ForeColor = Theme.Muted;
                _status.Text = p.Message;
                if (p.Total > 0)
                {
                    _progressBar.Style = ProgressBarStyle.Continuous;
                    _progressBar.Value = Math.Max(0, Math.Min(100, (int)Math.Round(p.Completed * 100.0 / p.Total)));
                }
            });
            var result = await _sync.ExecuteAsync(plan, progress);
            _progressBar.Visible = false;
            var summary = new StringBuilder();
            summary.Append($"同步完成：下载/更新 {result.Downloaded} 个文件，删除本地文件 {result.DeletedFiles} 个，删除本地目录 {result.DeletedDirectories} 个，创建本地目录 {result.CreatedDirectories} 个");
            if (result.Unchanged > 0) summary.Append($"，未变化 {result.Unchanged} 个");
            summary.Append("。");
            if (result.Failures.Count > 0)
            {
                summary.Append($"\r\n失败 {result.Failures.Count} 项：{result.Failures[0]}");
                if (result.Failures.Count > 1) summary.Append(" 等");
                _status.ForeColor = Theme.Danger;
                MessageBox.Show(this, summary.ToString(), "文件夹同步", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
            else
            {
                _status.ForeColor = Theme.Primary;
            }
            _status.Text = summary.ToString();
        }
        catch (UnauthorizedException)
        {
            _onUnauthorized();
            Close();
        }
        catch (ApiException ex)
        {
            _progressBar.Visible = false;
            _status.ForeColor = Theme.Danger;
            _status.Text = "同步失败：" + ex.Message;
        }
        catch (Exception ex)
        {
            _progressBar.Visible = false;
            _status.ForeColor = Theme.Danger;
            _status.Text = "同步失败：" + ex.Message;
        }
        finally
        {
            if (!IsDisposed) SetBusy(false);
        }
    }

    private static string BuildConfirmMessage(FolderSyncPlan plan)
    {
        var sb = new StringBuilder();
        sb.AppendLine("即将以云端为准同步文件夹：");
        sb.AppendLine();
        sb.AppendLine("网盘文件夹：" + (string.IsNullOrEmpty(plan.RemoteDir) ? "（网盘根目录）" : plan.RemoteDir));
        sb.AppendLine("本地文件夹：" + plan.LocalDir);
        sb.AppendLine();
        sb.AppendLine($"下载/更新文件：{plan.Downloads.Count}");
        sb.AppendLine($"删除本地多余文件：{plan.DeleteFiles.Count}");
        sb.AppendLine($"删除本地多余目录：{plan.DeleteDirectories.Count}");
        sb.AppendLine($"创建本地目录：{plan.CreateDirectories.Count}");
        sb.AppendLine($"保持不变：{plan.UnchangedFiles.Count}");
        sb.AppendLine();
        sb.Append("本地独有文件会被删除，本地修改会被云端版本覆盖，是否继续？");
        return sb.ToString();
    }

    private void SetBusy(bool busy)
    {
        _syncing = busy;
        _remoteBox.Enabled = !busy;
        _localBox.Enabled = !busy;
        _browseButton.Enabled = !busy;
        _syncButton.Enabled = !busy;
        _closeButton.Enabled = !busy;
        _syncButton.Text = busy ? "同步中…" : "开始同步";
    }

    private sealed class SyncSettings
    {
        public string RemoteDir { get; set; } = "";
        public string LocalDir { get; set; } = "";
    }
}
