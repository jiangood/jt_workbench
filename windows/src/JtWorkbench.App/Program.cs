using System;
using System.IO;
using System.Threading.Tasks;
using System.Windows.Forms;
using JtWorkbench.Core;

namespace JtWorkbench.App;

internal static class Program
{
    public const string DefaultApiBase = "https://jt.soulsoup.cn";

    [STAThread]
    private static void Main(string[] args)
    {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);

        if (Array.IndexOf(args, "--version") >= 0)
        {
            try { Console.WriteLine("JtWorkbench " + AppInfo.Version); } catch { }
            return;
        }
        if (Array.IndexOf(args, "--ui-smoke") >= 0)
        {
            var reportPath = ArgValue(args, "--ui-smoke-report");
            var shotPath = ArgValue(args, "--ui-smoke-shot");
            Environment.Exit(SmokeRunner.Run(reportPath, shotPath));
            return;
        }

        var apiBase = Environment.GetEnvironmentVariable("JT_API_BASE");
        if (string.IsNullOrWhiteSpace(apiBase)) apiBase = DefaultApiBase;
        for (var i = 0; i < args.Length - 1; i++)
        {
            if (args[i] == "--api-base") apiBase = args[i + 1];
        }

        static string? ArgValue(string[] argv, string name)
        {
            for (var i = 0; i < argv.Length - 1; i++)
            {
                if (argv[i] == name) return argv[i + 1];
            }
            return null;
        }

        var store = new SessionStore();
        var cacheDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "JtWorkbench");
        Directory.CreateDirectory(cacheDir);
        var notesCachePath = Path.Combine(cacheDir, "notes-cache.db");
        var api = new JtApiClient(apiBase, noteCachePath: notesCachePath) { SessionToken = store.Load() };

        while (true)
        {
            UserInfo? user = null;
            if (!string.IsNullOrWhiteSpace(api.SessionToken))
            {
                try
                {
                    user = api.GetLoginInfoAsync().GetAwaiter().GetResult();
                }
                catch (UnauthorizedException)
                {
                    api.SessionToken = null;
                    store.Clear();
                }
                catch (ApiException ex)
                {
                    MessageBox.Show("恢复登录状态失败：" + ex.Message, "个人工作台", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                }
            }

            if (user == null)
            {
                using var login = new LoginForm(api, store);
                if (login.ShowDialog() != DialogResult.OK || login.User == null) return;
                user = login.User;
            }

            using var main = new MainForm(api, store, user);
            Application.Run(main);
            if (!main.LogoutRequested) return;
        }
    }
}

internal static class ArgHelper
{
    public static string? Value(string[] args, string name)
    {
        for (var i = 0; i < args.Length - 1; i++)
        {
            if (args[i] == name) return args[i + 1];
        }
        return null;
    }
}

internal static class AppInfo
{
    public static string Version
    {
        get
        {
            var version = typeof(AppInfo).Assembly.GetName().Version;
            return version == null ? "2.2.7" : $"{version.Major}.{version.Minor}.{version.Build}";
        }
    }
}
