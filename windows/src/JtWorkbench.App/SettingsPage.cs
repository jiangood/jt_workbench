using System;
using System.Diagnostics;
using System.Drawing;
using System.Windows.Forms;
using JtWorkbench.Core;

namespace JtWorkbench.App;

internal sealed class SettingsPage : UserControl
{
    public SettingsPage(JtApiClient api, UserInfo user, Action onLogout)
    {
        BackColor = Theme.Background;
        var title = new Label
        {
            Text = "账号与设置",
            Font = Theme.TitleFont,
            ForeColor = Theme.PrimaryDark,
            AutoSize = true,
            Location = new Point(18, 16),
        };
        var account = new Label
        {
            Text = $"当前账号：{user.Name} ({user.Account})",
            AutoSize = true,
            Location = new Point(20, 64),
            Font = new Font("Microsoft YaHei UI", 11f),
        };
        var server = new Label
        {
            Text = "服务地址：" + api.BaseUrl,
            AutoSize = true,
            Location = new Point(20, 96),
            ForeColor = Theme.Muted,
        };
        var version = new Label
        {
            Text = $"客户端版本：{AppInfo.Version}",
            AutoSize = true,
            Location = new Point(20, 126),
            ForeColor = Theme.Muted,
        };
        var sessionTip = new Label
        {
            Text = "登录状态长期保持：180 天内有使用自动续期；退出登录后需重新输入密码。",
            AutoSize = true,
            Location = new Point(20, 156),
            ForeColor = Theme.Muted,
        };
        var releaseButton = Theme.CreateButton("打开 GitHub Releases");
        releaseButton.Location = new Point(20, 200);
        releaseButton.Click += (_, _) =>
        {
            try { Process.Start(new ProcessStartInfo("https://github.com/jiangood/jt_workbench/releases") { UseShellExecute = true }); }
            catch { }
        };
        var logout = Theme.CreateButton("退出登录", true);
        logout.Location = new Point(20, 250);
        logout.Size = new Size(140, 38);
        logout.Click += (_, _) => onLogout();

        Controls.AddRange(new Control[] { title, account, server, version, sessionTip, releaseButton, logout });
    }
}
