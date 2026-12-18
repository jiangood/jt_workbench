using System;
using System.Collections.Generic;
using System.Globalization;
using System.Text.RegularExpressions;

namespace JtWorkbench.Core;

public sealed class LrcLine
{
    public long TimeMs { get; set; }
    public string Text { get; set; } = "";
}

public static class LrcParser
{
    private static readonly Regex TimeTag = new(@"\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]", RegexOptions.Compiled);

    public static List<LrcLine> Parse(string? content)
    {
        var result = new List<LrcLine>();
        if (string.IsNullOrWhiteSpace(content)) return result;
        foreach (var raw in content!.Replace("\r\n", "\n").Replace('\r', '\n').Split('\n'))
        {
            var matches = TimeTag.Matches(raw);
            if (matches.Count == 0) continue;
            var last = matches[matches.Count - 1];
            var text = raw.Substring(last.Index + last.Length).Trim();
            if (text.Length == 0) continue;
            foreach (Match match in matches)
            {
                var minutes = long.TryParse(match.Groups[1].Value, NumberStyles.None, CultureInfo.InvariantCulture, out var m) ? m : 0;
                var seconds = long.TryParse(match.Groups[2].Value, NumberStyles.None, CultureInfo.InvariantCulture, out var sec) ? sec : 0;
                var fracRaw = match.Groups[3].Value;
                long millis;
                if (fracRaw.Length == 0) millis = 0;
                else if (fracRaw.Length == 1) millis = (long.TryParse(fracRaw, out var f1) ? f1 : 0) * 100;
                else if (fracRaw.Length == 2) millis = (long.TryParse(fracRaw, out var f2) ? f2 : 0) * 10;
                else millis = long.TryParse(fracRaw.Substring(0, 3), out var f3) ? f3 : 0;
                result.Add(new LrcLine { TimeMs = (minutes * 60 + seconds) * 1000 + millis, Text = text });
            }
        }
        result.Sort((a, b) => a.TimeMs.CompareTo(b.TimeMs));
        return result;
    }

    public static int CurrentIndex(IReadOnlyList<LrcLine> lines, long positionMs)
    {
        if (lines == null || lines.Count == 0) return -1;
        var low = 0;
        var high = lines.Count - 1;
        var result = -1;
        while (low <= high)
        {
            var mid = (low + high) / 2;
            if (lines[mid].TimeMs <= positionMs)
            {
                result = mid;
                low = mid + 1;
            }
            else
            {
                high = mid - 1;
            }
        }
        return result;
    }
}
