using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using JtWorkbench.Core;

namespace JtWorkbench.App;

/// <summary>
/// Windows CI 冒烟：不依赖真实网络/账号，用内置假接口跑主窗体各页面、封面加载与阅读器图片渲染。
/// </summary>
internal static class SmokeRunner
{
    public static int Run(string? reportPath, string? shotPath)
    {
        var report = new StringBuilder();
        var passed = true;
        try
        {
            VerifyLoginForm(report);
            RunMainSmoke(report, shotPath).GetAwaiter().GetResult();
        }
        catch (Exception ex)
        {
            passed = false;
            report.AppendLine("EXCEPTION: " + ex);
        }
        report.AppendLine(passed ? "RESULT: PASS" : "RESULT: FAIL");
        if (!string.IsNullOrEmpty(reportPath))
        {
            try
            {
                Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(reportPath))!);
                File.WriteAllText(reportPath, report.ToString(), new UTF8Encoding(false));
            }
            catch { }
        }
        return passed ? 0 : 1;
    }

    private static void VerifyLoginForm(StringBuilder report)
    {
        using var login = new LoginForm(new JtApiClient("https://smoke.test", new SmokeHandler()), new SessionStore());
        report.AppendLine("LOGIN_FORM_CREATED: PASS");
    }

    private static async Task RunMainSmoke(StringBuilder report, string? shotPath)
    {
        var api = new JtApiClient("https://smoke.test", new SmokeHandler()) { SessionToken = "smoke-token" };
        var store = new SessionStore();
        var user = new UserInfo { Id = "1", Name = "冒烟管理员", Account = "admin", Permissions = new List<string> { "*" } };
        var form = new MainForm(api, store, user);
        Exception? failure = null;
        form.Shown += async (_, _) =>
        {
            try
            {
                await Task.Delay(1200);
                var netdisk = form.CurrentPageForSmoke as NetdiskPage;
                Assert(netdisk != null && netdisk.ItemCountForSmoke > 0, report, "NETDISK_PAGE", $"count={netdisk?.ItemCountForSmoke}");

                netdisk!.OpenFolderForSmoke("音乐");
                await Task.Delay(1500);
                Assert(netdisk.IsMusicSpecialViewForSmoke && netdisk.EmbeddedMusicItemCountForSmoke > 0, report, "NETDISK_MUSIC_VIEW", $"special={netdisk.IsMusicSpecialViewForSmoke}, count={netdisk.EmbeddedMusicItemCountForSmoke}");
                netdisk.ToggleSpecialViewForSmoke();
                await Task.Delay(400);
                Assert(netdisk.IsFileViewForSpecialForSmoke, report, "NETDISK_MUSIC_FILE_VIEW", $"fileView={netdisk.IsFileViewForSpecialForSmoke}");
                netdisk.ToggleSpecialViewForSmoke();
                await Task.Delay(300);
                Assert(netdisk.IsMusicSpecialViewForSmoke, report, "NETDISK_MUSIC_TOGGLE_BACK", $"special={netdisk.IsMusicSpecialViewForSmoke}");

                netdisk.OpenFolderForSmoke("书籍");
                await Task.Delay(1800);
                Assert(netdisk.IsBooksSpecialViewForSmoke && netdisk.EmbeddedBooksItemCountForSmoke > 0, report, "NETDISK_BOOKS_VIEW", $"special={netdisk.IsBooksSpecialViewForSmoke}, count={netdisk.EmbeddedBooksItemCountForSmoke}");
                Assert(netdisk.EmbeddedBooksCoverCountForSmoke > 0, report, "NETDISK_BOOK_COVER_LOADED", $"covers={netdisk.EmbeddedBooksCoverCountForSmoke}");
                SaveShot(form, shotPath);
                netdisk.OpenFolderForSmoke("");
                await Task.Delay(600);

                form.NavigateForSmoke("notes");
                await Task.Delay(1000);
                var notes = form.CurrentPageForSmoke as NotesPage;
                Assert(notes != null && notes.ItemCountForSmoke > 0, report, "NOTES_PAGE", $"count={notes?.ItemCountForSmoke}");

                form.NavigateForSmoke("reminders");
                await Task.Delay(1000);
                var reminders = form.CurrentPageForSmoke as RemindersPage;
                Assert(reminders != null && reminders.ItemCountForSmoke > 0, report, "REMINDERS_PAGE", $"count={reminders?.ItemCountForSmoke}");

                form.NavigateForSmoke("settings");
                await Task.Delay(400);
                Assert(form.CurrentPageForSmoke is SettingsPage, report, "SETTINGS_PAGE", form.CurrentPageForSmoke?.GetType().Name ?? "null");

                using var reader = new BookReaderForm(api, new BookItem { Id = "b1", Title = "冒烟书籍" });
                reader.Show(form);
                await Task.Delay(1800);
                Assert(reader.IsReadyForSmoke, report, "READER_OPEN", $"ready={reader.IsReadyForSmoke}");
                Assert(reader.HasImageTagForSmoke, report, "READER_IMAGE_HTML", $"hasImage={reader.HasImageTagForSmoke}");
                SaveShot(reader, shotPath == null ? null : shotPath + ".reader.png");
                reader.Close();
            }
            catch (Exception ex)
            {
                failure = ex;
                report.AppendLine("MAIN_SMOKE_EXCEPTION: " + ex);
            }
            finally
            {
                try { form.Close(); } catch { }
            }
        };
        Application.Run(form);
        if (failure != null) report.AppendLine("FAILURE: " + failure);
        await Task.CompletedTask;
    }

    private static void Assert(bool condition, StringBuilder report, string name, string detail)
    {
        report.AppendLine($"{name}: {(condition ? "PASS" : "FAIL")} ({detail})");
        if (!condition) throw new InvalidOperationException(name + " failed: " + detail);
    }

    private static void SaveShot(Form form, string? path)
    {
        if (string.IsNullOrEmpty(path)) return;
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(path))!);
            using var bitmap = new Bitmap(Math.Max(1, form.Width), Math.Max(1, form.Height));
            form.DrawToBitmap(bitmap, new Rectangle(0, 0, bitmap.Width, bitmap.Height));
            bitmap.Save(path, ImageFormat.Png);
        }
        catch { }
    }

    private sealed class SmokeHandler : HttpMessageHandler
    {
        private readonly byte[] _epub = BuildSmokeEpub();
        private readonly byte[] _png = BuildSmokePng();

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var path = request.RequestUri?.AbsolutePath ?? "";
            var query = request.RequestUri?.Query ?? "";
            if (path.Contains("/api/book/cover/proxy")) return Bytes(_png, "image/png");
            if (path.Contains("/api/book/file/")) return Bytes(_epub, "application/epub+zip");
            if (path.EndsWith("/api/note/folders"))
            {
                return Json("{\"success\":true,\"code\":200,\"data\":[{\"id\":\"f1\",\"name\":\"默认文件夹\"}]}");
            }
            if (path.EndsWith("/api/note/page"))
            {
                return Json("{\"success\":true,\"code\":200,\"data\":{\"content\":[{\"id\":\"n1\",\"title\":\"冒烟笔记\",\"content\":\"# 标题\\n\\n正文内容\",\"folderId\":\"f1\",\"folderName\":\"默认文件夹\",\"encrypted\":false,\"starred\":true,\"updateTime\":\"2026-12-18T10:00:00\"}]}}");
            }
            if (path.EndsWith("/api/reminder/page"))
            {
                return Json("{\"success\":true,\"code\":200,\"data\":{\"content\":[{\"id\":\"r1\",\"title\":\"冒烟农历提醒\",\"lunar\":true,\"lunarMonth\":8,\"lunarDay\":15,\"lunarLeap\":false,\"type\":\"yearly\",\"enabled\":true,\"nextOccurrenceDate\":\"2026-09-25\",\"countdownDays\":2,\"remindOffsets\":0,\"remindOffsetsJson\":\"0\",\"remindAt\":\"09:00\"}]}}");
            }
            if (path.EndsWith("/api/book/page"))
            {
                return Json("{\"success\":true,\"code\":200,\"data\":{\"content\":[{\"id\":\"b1\",\"title\":\"冒烟书籍\",\"author\":\"测试作者\",\"status\":\"reading\",\"progress\":30,\"coverUrl\":\"/api/book/cover/proxy?url=https%3A%2F%2Fimg1.doubanio.com%2Fcover.jpg\"}]}}");
            }
            if (path.EndsWith("/api/music/page"))
            {
                return Json("{\"success\":true,\"code\":200,\"data\":{\"content\":[{\"id\":\"m1\",\"title\":\"冒烟音乐\",\"artist\":\"测试歌手\",\"album\":\"测试专辑\",\"duration\":180,\"format\":\"mp3\",\"filename\":\"测试歌手 - 冒烟音乐.mp3\",\"size\":2048,\"version\":\"mv1\"}]}}");
            }
            if (path.EndsWith("/api/netdisk/list"))
            {
                return Json("{\"success\":true,\"code\":200,\"data\":[{\"path\":\"音乐\",\"name\":\"音乐\",\"isDir\":true,\"size\":0},{\"path\":\"文档\",\"name\":\"文档\",\"isDir\":true,\"size\":0},{\"path\":\"说明.txt\",\"name\":\"说明.txt\",\"isDir\":false,\"size\":12,\"mtime\":1700000000000,\"updateTime\":\"2026-12-18 10:00:00\"}]}");
            }
            if (path.Contains("/api/music/file/"))
            {
                return Bytes(BuildSmokeWav(), "audio/wav");
            }
            if (path.EndsWith("/api/public/login-info"))
            {
                return Json("{\"success\":true,\"code\":200,\"data\":{\"loginInfo\":{\"id\":\"1\",\"name\":\"冒烟管理员\",\"account\":\"admin\"}}}");
            }
            return Json("{\"success\":true,\"code\":200,\"data\":null}");
        }

        private static Task<HttpResponseMessage> Json(string body) =>
            Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(body, Encoding.UTF8, "application/json"),
            });

        private static Task<HttpResponseMessage> Bytes(byte[] data, string mime) =>
            Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new ByteArrayContent(data),
            });

        private static byte[] BuildSmokePng()
        {
            using var bmp = new Bitmap(88, 120);
            using (var g = Graphics.FromImage(bmp))
            {
                g.Clear(Color.FromArgb(0x2F, 0x6B, 0x4F));
                g.FillRectangle(Brushes.White, 10, 16, 68, 16);
                g.FillRectangle(Brushes.White, 10, 44, 50, 8);
            }
            using var ms = new MemoryStream();
            bmp.Save(ms, ImageFormat.Png);
            return ms.ToArray();
        }

        private static byte[] BuildSmokeWav()
        {
            const int sampleRate = 8000;
            const int samples = 800;
            using var ms = new MemoryStream();
            using var writer = new BinaryWriter(ms, Encoding.ASCII, true);
            writer.Write(Encoding.ASCII.GetBytes("RIFF"));
            writer.Write(36 + samples * 2);
            writer.Write(Encoding.ASCII.GetBytes("WAVE"));
            writer.Write(Encoding.ASCII.GetBytes("fmt "));
            writer.Write(16);
            writer.Write((short)1);
            writer.Write((short)1);
            writer.Write(sampleRate);
            writer.Write(sampleRate * 2);
            writer.Write((short)2);
            writer.Write((short)16);
            writer.Write(Encoding.ASCII.GetBytes("data"));
            writer.Write(samples * 2);
            for (var i = 0; i < samples; i++) writer.Write((short)0);
            return ms.ToArray();
        }

        private static byte[] BuildSmokeEpub()
        {
            using var ms = new MemoryStream();
            using (var zip = new ZipArchive(ms, ZipArchiveMode.Create, true))
            {
                AddText(zip, "mimetype", "application/epub+zip");
                AddText(zip, "META-INF/container.xml",
                    "<?xml version=\"1.0\"?><container version=\"1.0\" xmlns=\"urn:oasis:names:tc:opendocument:xmlns:container\"><rootfiles><rootfile full-path=\"OEBPS/content.opf\" media-type=\"application/oebps-package+xml\"/></rootfiles></container>");
                AddText(zip, "OEBPS/content.opf",
                    "<?xml version=\"1.0\" encoding=\"UTF-8\"?><package xmlns=\"http://www.idpf.org/2007/opf\" version=\"3.0\"><metadata xmlns:dc=\"http://purl.org/dc/elements/1.1/\"><dc:title>冒烟书籍</dc:title><dc:creator>测试作者</dc:creator></metadata><manifest><item id=\"nav\" href=\"nav.xhtml\" media-type=\"application/xhtml+xml\" properties=\"nav\"/><item id=\"c1\" href=\"chapter1.xhtml\" media-type=\"application/xhtml+xml\"/><item id=\"img\" href=\"pic.png\" media-type=\"image/png\"/></manifest><spine><itemref idref=\"c1\"/></spine></package>");
                AddText(zip, "OEBPS/nav.xhtml", "<html><body><nav><ol><li><a href=\"chapter1.xhtml\">第一章 开始</a></li></ol></nav></body></html>");
                AddText(zip, "OEBPS/chapter1.xhtml", "<html><body><h1>第一章</h1><p>中文正文与图片测试</p><img src=\"pic.png\"/></body></html>");
                var png = BuildSmokePng();
                var imageEntry = zip.CreateEntry("OEBPS/pic.png");
                using var output = imageEntry.Open();
                output.Write(png, 0, png.Length);
            }
            return ms.ToArray();
        }

        private static void AddText(ZipArchive zip, string name, string text)
        {
            var entry = zip.CreateEntry(name);
            using var writer = new StreamWriter(entry.Open(), new UTF8Encoding(false));
            writer.Write(text);
        }
    }
}
