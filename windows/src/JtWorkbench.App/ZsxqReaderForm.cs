using System;
using System.Drawing;
using System.Text.RegularExpressions;
using System.Windows.Forms;
using JtWorkbench.Core;

namespace JtWorkbench.App;

internal sealed class ZsxqReaderForm : Form
{
    private readonly TextBox _body;

    public ZsxqReaderForm(ZsxqTopicItem item)
    {
        Theme.ApplyForm(this);
        Text = string.IsNullOrWhiteSpace(item.ArticleTitle) ? "知识星球" : item.ArticleTitle!;
        StartPosition = FormStartPosition.CenterParent;
        Width = 920;
        Height = 720;
        MinimumSize = new Size(640, 480);

        var header = new Panel
        {
            Dock = DockStyle.Top,
            Height = 86,
            BackColor = Theme.Background,
            Padding = new Padding(20, 14, 20, 8),
        };

        var title = new Label
        {
            Dock = DockStyle.Top,
            Height = 34,
            Text = string.IsNullOrWhiteSpace(item.ArticleTitle)
                ? (string.IsNullOrWhiteSpace(item.Author) ? "动态详情" : item.Author + " 的动态")
                : item.ArticleTitle!,
            Font = Theme.PageTitleFont,
            ForeColor = Theme.Text,
            AutoEllipsis = true,
        };

        var metaText = string.Join(" · ", new[]
        {
            string.IsNullOrWhiteSpace(item.Author) ? null : item.Author!.Trim(),
            string.IsNullOrWhiteSpace(item.SourceCreateTime) ? null : FormatTime(item.SourceCreateTime!),
        }.WhereNotNull());
        var meta = new Label
        {
            Dock = DockStyle.Top,
            Height = 20,
            Text = metaText,
            Font = Theme.SmallFont,
            ForeColor = Theme.Muted,
            AutoEllipsis = true,
        };

        header.Controls.Add(meta);
        header.Controls.Add(title);

        _body = new TextBox
        {
            Dock = DockStyle.Fill,
            Multiline = true,
            ReadOnly = true,
            ScrollBars = ScrollBars.Vertical,
            BorderStyle = BorderStyle.None,
            BackColor = Color.White,
            ForeColor = Theme.Text,
            Font = new Font("Microsoft YaHei UI", 10.5f),
            WordWrap = true,
        };
        // 内边距效果
        var bodyHost = new Panel
        {
            Dock = DockStyle.Fill,
            BackColor = Color.White,
            Padding = new Padding(20, 12, 20, 20),
        };
        bodyHost.Controls.Add(_body);

        Controls.Add(bodyHost);
        Controls.Add(header);

        _body.Text = ToReadableText(item.ArticleContent, item.Digest);
        // 光标回到开头
        _body.SelectionStart = 0;
        _body.SelectionLength = 0;
    }

    private static string FormatTime(string raw)
    {
        if (DateTime.TryParse(raw, out var dt)) return dt.ToString("yyyy-MM-dd HH:mm");
        return raw.Length > 16 ? raw.Substring(0, 16).Replace('T', ' ') : raw;
    }

    private static string ToReadableText(string? html, string? digest)
    {
        var h = (html ?? "").Trim();
        if (h.Length == 0) return (digest ?? "").Trim();

        var s = h;
        s = Regex.Replace(s, @"<\s*br\s*/?>", "\n", RegexOptions.IgnoreCase);
        s = Regex.Replace(s, @"</\s*(p|div|li|h1|h2|h3|h4|h5|h6|blockquote|pre|tr)\s*>", "\n", RegexOptions.IgnoreCase);
        s = Regex.Replace(s, @"<\s*li\b[^>]*>", "· ", RegexOptions.IgnoreCase);
        s = Regex.Replace(s, @"<[^>]+>", "");
        s = System.Net.WebUtility.HtmlDecode(s);
        s = s.Replace("\r\n", "\n").Replace("\r", "\n");
        s = Regex.Replace(s, @"[ \t]+\n", "\n");
        s = Regex.Replace(s, @"\n{3,}", "\n\n");
        return s.Trim();
    }
}

internal static class ZsxqStringArrayExtensions
{
    public static System.Collections.Generic.IEnumerable<string> WhereNotNull(this string?[] values)
    {
        foreach (var v in values)
        {
            if (!string.IsNullOrWhiteSpace(v)) yield return v!;
        }
    }
}
