using System.Net;
using System.Net.Http;
using System.Text;
using JtWorkbench.Core;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Xunit;

namespace JtWorkbench.Core.Tests;

public class FolderSyncTests
{
    [Fact]
    public async Task MirrorsCloudToLocalOneWayAndDetectsChanges()
    {
        var root = Path.Combine(Path.GetTempPath(), "jt-folder-sync-" + Guid.NewGuid().ToString("N"));
        var local = Path.Combine(root, "local");
        var state = Path.Combine(root, "state");
        Directory.CreateDirectory(Path.Combine(local, "extraDir"));
        Directory.CreateDirectory(Path.Combine(local, "子目录"));
        await File.WriteAllTextAsync(Path.Combine(local, "a.mp3"), "old");
        await File.WriteAllTextAsync(Path.Combine(local, "extra.txt"), "extra");
        await File.WriteAllTextAsync(Path.Combine(local, "extraDir", "x.txt"), "x");
        await File.WriteAllTextAsync(Path.Combine(local, "子目录", "y.txt"), "y");

        var files = new Dictionary<string, (string Name, byte[] Bytes, long MTime, string UpdateTime)>
        {
            ["音乐/a.mp3"] = ("a.mp3", Encoding.UTF8.GetBytes("cloud-audio-1"), 1700000000000, "2026-12-18 10:00:00"),
            ["音乐/子目录/b.flac"] = ("b.flac", Encoding.UTF8.GetBytes("cloud-flac-1"), 1700000001000, "2026-12-18 10:01:00"),
        };
        var dirs = new List<string> { "音乐/子目录", "音乐/空目录" };
        var handler = BuildHandler(files, dirs);
        var api = new JtApiClient("https://example.test", handler) { SessionToken = "tok" };
        var service = new FolderSyncService(api, new FolderSyncStateStore(state));
        try
        {
            var plan = await service.BuildPlanAsync("音乐", local);
            Assert.Equal(2, plan.Downloads.Count);
            Assert.Contains(plan.DeleteFiles, p => p == "extra.txt");
            Assert.Contains(plan.DeleteFiles, p => p == "extraDir/x.txt");
            Assert.Contains(plan.DeleteFiles, p => p == "子目录/y.txt");
            Assert.Contains(plan.DeleteDirectories, p => p == "extraDir");
            Assert.Contains(plan.CreateDirectories, p => p == "空目录");

            var result = await service.ExecuteAsync(plan);
            Assert.Empty(result.Failures);
            Assert.Equal(2, result.Downloaded);
            Assert.Equal(3, result.DeletedFiles);
            Assert.Equal(1, result.DeletedDirectories);
            Assert.Equal(1, result.CreatedDirectories);
            Assert.Equal("cloud-audio-1", await File.ReadAllTextAsync(Path.Combine(local, "a.mp3")));
            Assert.Equal("cloud-flac-1", await File.ReadAllTextAsync(Path.Combine(local, "子目录", "b.flac")));
            Assert.True(Directory.Exists(Path.Combine(local, "空目录")));
            Assert.False(File.Exists(Path.Combine(local, "extra.txt")));
            Assert.False(Directory.Exists(Path.Combine(local, "extraDir")));
            Assert.False(File.Exists(Path.Combine(local, "子目录", "y.txt")));

            var second = await service.BuildPlanAsync("音乐", local);
            Assert.False(second.HasChanges);
            Assert.Equal(2, second.UnchangedFiles.Count);

            // 云端文件变更（大小与版本信息都变化）-> 下载覆盖本地。
            files["音乐/a.mp3"] = ("a.mp3", Encoding.UTF8.GetBytes("cloud-audio-2"), 1700000002000, "2026-12-18 10:02:00");
            var changed = await service.BuildPlanAsync("音乐", local);
            Assert.Single(changed.Downloads);
            Assert.Equal("a.mp3", changed.Downloads[0].File.RelativePath);
            var changedResult = await service.ExecuteAsync(changed);
            Assert.Empty(changedResult.Failures);
            Assert.Equal("cloud-audio-2", await File.ReadAllTextAsync(Path.Combine(local, "a.mp3")));

            // 本地修改哪怕大小不变，也会被云端版本覆盖。
            var localA = Path.Combine(local, "a.mp3");
            await File.WriteAllTextAsync(localA, "local-modify");
            File.SetLastWriteTimeUtc(localA, DateTime.UtcNow.AddMinutes(5));
            var localChanged = await service.BuildPlanAsync("音乐", local);
            Assert.Single(localChanged.Downloads);
            Assert.Equal("a.mp3", localChanged.Downloads[0].File.RelativePath);
            await service.ExecuteAsync(localChanged);
            Assert.Equal("cloud-audio-2", await File.ReadAllTextAsync(localA));

            // 本地多余文件与云端已删除的文件都会被清理。
            await File.WriteAllTextAsync(Path.Combine(local, "rogue.txt"), "rogue");
            files.Remove("音乐/子目录/b.flac");
            var deletePlan = await service.BuildPlanAsync("音乐", local);
            Assert.Contains(deletePlan.DeleteFiles, p => p == "rogue.txt");
            Assert.Contains(deletePlan.DeleteFiles, p => p == "子目录/b.flac");
            var deleteResult = await service.ExecuteAsync(deletePlan);
            Assert.Empty(deleteResult.Failures);
            Assert.False(File.Exists(Path.Combine(local, "rogue.txt")));
            Assert.False(File.Exists(Path.Combine(local, "子目录", "b.flac")));
            Assert.True(Directory.Exists(Path.Combine(local, "子目录")));
        }
        finally
        {
            if (Directory.Exists(root)) Directory.Delete(root, true);
        }
    }

    [Fact]
    public async Task MissingRemoteFolderFailsWithoutTouchingLocalFiles()
    {
        var root = Path.Combine(Path.GetTempPath(), "jt-folder-sync-" + Guid.NewGuid().ToString("N"));
        var local = Path.Combine(root, "local");
        var state = Path.Combine(root, "state");
        Directory.CreateDirectory(local);
        await File.WriteAllTextAsync(Path.Combine(local, "keep.txt"), "keep");
        var handler = new FakeHandler(request =>
        {
            var path = request.RequestUri!.AbsolutePath;
            if (path.EndsWith("/api/netdisk/stat"))
            {
                return Json("{\"success\":true,\"code\":200,\"data\":null}");
            }
            throw new InvalidOperationException("不应继续请求：" + request.RequestUri);
        });
        var service = new FolderSyncService(new JtApiClient("https://example.test", handler), new FolderSyncStateStore(state));
        try
        {
            var ex = await Assert.ThrowsAsync<ApiException>(() => service.BuildPlanAsync("不存在", local));
            Assert.Contains("网盘文件夹不存在", ex.Message);
            Assert.Equal("keep", await File.ReadAllTextAsync(Path.Combine(local, "keep.txt")));
        }
        finally
        {
            if (Directory.Exists(root)) Directory.Delete(root, true);
        }
    }

    [Fact]
    public async Task ResolvesFileAndDirectoryConflicts()
    {
        var root = Path.Combine(Path.GetTempPath(), "jt-folder-sync-" + Guid.NewGuid().ToString("N"));
        var local = Path.Combine(root, "local");
        var state = Path.Combine(root, "state");
        Directory.CreateDirectory(Path.Combine(local, "子目录"));
        await File.WriteAllTextAsync(Path.Combine(local, "子目录", "inside.txt"), "inside");
        await File.WriteAllTextAsync(Path.Combine(local, "资料"), "local-file");
        var files = new Dictionary<string, (string Name, byte[] Bytes, long MTime, string UpdateTime)>
        {
            ["音乐/子目录"] = ("子目录", Encoding.UTF8.GetBytes("remote-file"), 1700000000000, "2026-12-18 10:00:00"),
        };
        var dirs = new List<string> { "音乐/资料" };
        var handler = BuildHandler(files, dirs);
        var service = new FolderSyncService(
            new JtApiClient("https://example.test", handler) { SessionToken = "tok" },
            new FolderSyncStateStore(state));
        try
        {
            var plan = await service.BuildPlanAsync("音乐", local);
            Assert.Contains(plan.DeleteFiles, p => p == "子目录/inside.txt");
            Assert.Contains(plan.DeleteFiles, p => p == "资料");
            Assert.Contains(plan.DeleteDirectories, p => p == "子目录");
            Assert.Contains(plan.CreateDirectories, p => p == "资料");
            Assert.Single(plan.Downloads);
            var result = await service.ExecuteAsync(plan);
            Assert.Empty(result.Failures);
            Assert.True(File.Exists(Path.Combine(local, "子目录")));
            Assert.Equal("remote-file", await File.ReadAllTextAsync(Path.Combine(local, "子目录")));
            Assert.True(Directory.Exists(Path.Combine(local, "资料")));
        }
        finally
        {
            if (Directory.Exists(root)) Directory.Delete(root, true);
        }
    }

    private static FakeHandler BuildHandler(
        Dictionary<string, (string Name, byte[] Bytes, long MTime, string UpdateTime)> files,
        List<string> directories)
    {
        return new FakeHandler(request =>
        {
            var uri = request.RequestUri!;
            var path = uri.AbsolutePath;
            if (path.EndsWith("/api/netdisk/stat"))
            {
                var target = QueryValue(uri, "path");
                var isDir = directories.Any(d => d == target || d.StartsWith(target + "/", StringComparison.OrdinalIgnoreCase));
                var isFile = files.ContainsKey(target);
                if (!isDir && !isFile)
                {
                    return Json("{\"success\":true,\"code\":200,\"data\":null}");
                }
                return Json(new JObject
                {
                    ["success"] = true,
                    ["code"] = 200,
                    ["data"] = new JObject
                    {
                        ["path"] = target,
                        ["name"] = target.Split('/').Last(),
                        ["isDir"] = isDir,
                        ["size"] = isFile ? files[target].Bytes.Length : 0,
                    },
                }.ToString(Formatting.None));
            }
            if (path.EndsWith("/api/netdisk/list"))
            {
                var dir = QueryValue(uri, "dir");
                var prefix = string.IsNullOrEmpty(dir) ? "" : dir + "/";
                var content = new JArray();
                foreach (var childDir in directories.Where(d => d.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) && d.Length > prefix.Length && !d.Substring(prefix.Length).Contains('/')))
                {
                    var name = childDir.Substring(prefix.Length);
                    content.Add(new JObject
                    {
                        ["path"] = childDir,
                        ["name"] = name,
                        ["isDir"] = true,
                        ["size"] = 0,
                    });
                }
                foreach (var pair in files.Where(f => f.Key.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) && f.Key.Length > prefix.Length && !f.Key.Substring(prefix.Length).Contains('/')))
                {
                    var name = pair.Key.Substring(prefix.Length);
                    content.Add(new JObject
                    {
                        ["path"] = pair.Key,
                        ["name"] = name,
                        ["isDir"] = false,
                        ["size"] = pair.Value.Bytes.Length,
                        ["mtime"] = pair.Value.MTime,
                        ["updateTime"] = pair.Value.UpdateTime,
                    });
                }
                return Json(new JObject
                {
                    ["success"] = true,
                    ["code"] = 200,
                    ["data"] = content,
                }.ToString(Formatting.None));
            }
            if (path.EndsWith("/api/netdisk/download"))
            {
                var target = QueryValue(uri, "path");
                if (!files.TryGetValue(target, out var file))
                {
                    return new HttpResponseMessage(HttpStatusCode.NotFound)
                    {
                        Content = new ByteArrayContent(Array.Empty<byte>()),
                    };
                }
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new ByteArrayContent(file.Bytes),
                };
            }
            return Json("{\"success\":false,\"code\":404,\"message\":\"not found\"}");
        });
    }

    private static string QueryValue(Uri uri, string name)
    {
        foreach (var part in uri.Query.TrimStart('?').Split('&', StringSplitOptions.RemoveEmptyEntries))
        {
            var idx = part.IndexOf('=');
            if (idx < 0) continue;
            if (string.Equals(part.Substring(0, idx), name, StringComparison.Ordinal))
            {
                return Uri.UnescapeDataString(part.Substring(idx + 1));
            }
        }
        return "";
    }

    private static HttpResponseMessage Json(string body) => new(HttpStatusCode.OK)
    {
        Content = new StringContent(body, Encoding.UTF8, "application/json"),
    };
}
