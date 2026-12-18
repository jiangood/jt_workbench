using System;
using System.Drawing;
using System.Threading.Tasks;
using System.Windows.Forms;
using JtWorkbench.Core;

namespace JtWorkbench.App;

internal sealed class LoginForm : Form
{
    private readonly JtApiClient _api;
    private readonly SessionStore _store;
    private readonly TextBox _username;
    private readonly TextBox _password;
    private readonly Button _loginButton;
    private readonly Label _errorLabel;

    public UserInfo? User { get; private set; }

    public LoginForm(JtApiClient api, SessionStore store)
    {
        _api = api;
        _store = store;
        Theme.ApplyForm(this);
        Text = "个人工作台 - 登录";
        StartPosition = FormStartPosition.CenterScreen;
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        MinimizeBox = false;
        ClientSize = new Size(448, 440);
        DoubleBuffered = true;

        var accent = new Panel
        {
            Dock = DockStyle.Top,
            Height = 6,
            BackColor = Theme.Primary,
        };
        var title = new Label
        {
            Text = "个人工作台",
            Font = new Font(Theme.UiFontFamily, 20f, FontStyle.Bold),
            ForeColor = Theme.Primary,
            AutoSize = true,
            Location = new Point(46, 38),
            BackColor = Color.Transparent,
        };
        var subtitle = new Label
        {
            Text = "登录一次后长期保持登录（180 天内有使用自动续期）",
            ForeColor = Theme.Muted,
            Font = Theme.SmallFont,
            AutoSize = false,
            Location = new Point(48, 86),
            Size = new Size(352, 22),
            TextAlign = ContentAlignment.MiddleLeft,
        };

        var userLabel = new Label
        {
            Text = "账号",
            ForeColor = Theme.Muted,
            Font = Theme.BaseFont,
            AutoSize = true,
            Location = new Point(46, 130),
        };
        _username = Theme.CreateTextBox("请输入账号");
        _username.Location = new Point(46, 152);
        _username.Width = 352;
        _username.Font = new Font(Theme.UiFontFamily, 11f);
        _username.AccessibleName = "账号";
        _username.TextChanged += (_, _) => ClearError();

        var pwdLabel = new Label
        {
            Text = "密码",
            ForeColor = Theme.Muted,
            Font = Theme.BaseFont,
            AutoSize = true,
            Location = new Point(46, 202),
        };
        _password = Theme.CreateTextBox("请输入密码");
        _password.Location = new Point(46, 224);
        _password.Width = 352;
        _password.Font = new Font(Theme.UiFontFamily, 11f);
        _password.UseSystemPasswordChar = true;
        _password.AccessibleName = "密码";
        _password.TabIndex = 1;
        _password.TextChanged += (_, _) => ClearError();

        var showPassword = new CheckBox
        {
            Text = "显示密码",
            AutoSize = true,
            Font = Theme.SmallFont,
            ForeColor = Theme.Muted,
            BackColor = Theme.Background,
            FlatStyle = FlatStyle.System,
            Location = new Point(360, 256),
            Cursor = Cursors.Hand,
            AccessibleName = "显示密码",
            TabIndex = 2,
        };
        showPassword.CheckedChanged += (_, _) => _password.UseSystemPasswordChar = !showPassword.Checked;
        _username.TabIndex = 0;

        _errorLabel = new Label
        {
            ForeColor = Theme.Danger,
            Font = Theme.BaseFont,
            AutoSize = false,
            Location = new Point(46, 286),
            Size = new Size(352, 28),
            TextAlign = ContentAlignment.MiddleLeft,
            AutoEllipsis = true,
            AccessibleRole = AccessibleRole.Alert,
        };

        _loginButton = Theme.CreateBlockButton("登录", ButtonKind.Primary);
        _loginButton.Location = new Point(46, 322);
        _loginButton.Size = new Size(352, 42);
        _loginButton.Font = new Font(Theme.UiFontFamily, 10.5f, FontStyle.Bold);
        _loginButton.TabIndex = 3;
        _loginButton.Click += async (_, _) => await LoginAsync();

        var hint = new Label
        {
            Text = "按 Enter 登录 · 登录状态将安全保存在本机",
            ForeColor = Theme.Subtle,
            Font = Theme.SmallFont,
            AutoSize = false,
            Location = new Point(46, 384),
            Size = new Size(352, 20),
            TextAlign = ContentAlignment.MiddleCenter,
        };

        AcceptButton = _loginButton;
        Controls.AddRange(new Control[]
        {
            accent, title, subtitle, userLabel, _username, pwdLabel, _password, showPassword, _errorLabel, _loginButton, hint,
        });
        Shown += (_, _) =>
        {
            if (string.IsNullOrEmpty(_username.Text)) _username.Focus();
            else _password.Focus();
        };
    }

    private void ClearError()
    {
        if (_errorLabel.Text.Length > 0) _errorLabel.Text = "";
    }

    private async Task LoginAsync()
    {
        var username = _username.Text.Trim();
        var password = _password.Text;
        if (string.IsNullOrEmpty(username))
        {
            _errorLabel.Text = "请输入账号";
            _username.Focus();
            return;
        }
        if (string.IsNullOrEmpty(password))
        {
            _errorLabel.Text = "请输入密码";
            _password.Focus();
            return;
        }
        _loginButton.Enabled = false;
        _loginButton.Text = "登录中…";
        _errorLabel.Text = "";
        try
        {
            var user = await _api.LoginAsync(username, password);
            if (!string.IsNullOrWhiteSpace(_api.SessionToken)) _store.Save(_api.SessionToken!);
            User = user;
            DialogResult = DialogResult.OK;
            Close();
        }
        catch (Exception ex)
        {
            _errorLabel.Text = ex.Message;
        }
        finally
        {
            _loginButton.Enabled = true;
            _loginButton.Text = "登录";
        }
    }
}
