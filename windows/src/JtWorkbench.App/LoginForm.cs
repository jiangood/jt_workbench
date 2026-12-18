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
        ClientSize = new Size(420, 360);

        var title = new Label
        {
            Text = "个人工作台",
            Font = new Font("Microsoft YaHei UI", 20f, FontStyle.Bold),
            ForeColor = Theme.Primary,
            AutoSize = true,
            Location = new Point(40, 34),
        };
        var subtitle = new Label
        {
            Text = "登录一次后长期保持登录（180 天内有使用自动续期）",
            ForeColor = Theme.Muted,
            AutoSize = true,
            Location = new Point(43, 82),
        };
        var userLabel = new Label { Text = "账号", AutoSize = true, Location = new Point(43, 122) };
        _username = Theme.CreateTextBox();
        _username.Location = new Point(43, 146);
        _username.Width = 334;
        _username.Font = new Font("Microsoft YaHei UI", 11f);

        var pwdLabel = new Label { Text = "密码", AutoSize = true, Location = new Point(43, 184) };
        _password = Theme.CreateTextBox();
        _password.Location = new Point(43, 208);
        _password.Width = 334;
        _password.Font = new Font("Microsoft YaHei UI", 11f);
        _password.UseSystemPasswordChar = true;

        _errorLabel = new Label
        {
            ForeColor = Color.FromArgb(0xB3, 0x26, 0x1E),
            AutoSize = false,
            Location = new Point(43, 250),
            Size = new Size(334, 22),
        };

        _loginButton = Theme.CreateButton("登录", true);
        _loginButton.Location = new Point(43, 284);
        _loginButton.Size = new Size(334, 42);
        _loginButton.Click += async (_, _) => await LoginAsync();

        AcceptButton = _loginButton;
        Controls.AddRange(new Control[]
        {
            title, subtitle, userLabel, _username, pwdLabel, _password, _errorLabel, _loginButton,
        });
    }

    private async Task LoginAsync()
    {
        var username = _username.Text.Trim();
        var password = _password.Text;
        if (string.IsNullOrEmpty(username) || string.IsNullOrEmpty(password))
        {
            _errorLabel.Text = "请输入账号和密码";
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
        catch (ApiException ex)
        {
            _errorLabel.Text = ex.Message;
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
