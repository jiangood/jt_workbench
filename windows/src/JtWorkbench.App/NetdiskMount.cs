using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using Fsp;
using JtWorkbench.Core;
using FileInfo = Fsp.Interop.FileInfo;
using VolumeInfo = Fsp.Interop.VolumeInfo;

namespace JtWorkbench.App;

internal sealed class NetdiskMountedDrive
{
    public string Drive { get; set; } = "";
    public FileSystemHost Host { get; set; } = null!;
    public NetdiskFileSystem FileSystem { get; set; } = null!;
}

internal sealed class NetdiskMountManager : IDisposable
{
    private readonly JtApiClient _api;
    private readonly object _gate = new();
    private readonly Dictionary<string, NetdiskMountedDrive> _mounts = new(StringComparer.OrdinalIgnoreCase);

    public NetdiskMountManager(JtApiClient api)
    {
        _api = api;
    }

    public static bool IsWinFspInstalled
    {
        get
        {
            try
            {
                var dir = Environment.SystemDirectory;
                return File.Exists(Path.Combine(dir, "winfsp-x64.dll")) ||
                       File.Exists(Path.Combine(dir, "winfsp.dll")) ||
                       File.Exists(Path.Combine(dir, "winfsp-arm64.dll"));
            }
            catch
            {
                return false;
            }
        }
    }

    public IReadOnlyList<NetdiskMountedDrive> MountedDrives
    {
        get
        {
            lock (_gate) return _mounts.Values.OrderBy(item => item.Drive, StringComparer.OrdinalIgnoreCase).ToList();
        }
    }

    public static List<string> AvailableDriveLetters()
    {
        var used = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        try
        {
            foreach (var drive in DriveInfo.GetDrives()) used.Add(drive.Name.TrimEnd('\\'));
        }
        catch
        {
            /* 忽略枚举失败 */
        }
        var result = new List<string>();
        foreach (var letter in "DEFGHIJKLMNOPQRSTUVWXYZ")
        {
            var name = letter + ":";
            if (!used.Contains(name)) result.Add(name);
        }
        return result;
    }

    public string Mount(string drive)
    {
        var target = NormalizeDrive(drive);
        if (!IsWinFspInstalled)
        {
            throw new InvalidOperationException(
                "未检测到 WinFsp 驱动。请先安装 WinFsp（https://winfsp.dev/rel/），然后重新打开网盘页面进行挂载。");
        }
        lock (_gate)
        {
            if (_mounts.ContainsKey(target)) throw new InvalidOperationException($"{target} 已经挂载");
            if (Directory.Exists(target + "\\"))
            {
                throw new InvalidOperationException($"盘符 {target} 已被占用，请选择其他盘符");
            }
            var fs = new NetdiskFileSystem(_api);
            var host = new FileSystemHost(fs)
            {
                FileSystemName = "-JTNETDISK",
                VolumeCreationTime = (ulong)DateTime.UtcNow.ToFileTimeUtc(),
                VolumeSerialNumber = 0x4A54574E,
                CaseSensitiveSearch = false,
                CasePreservedNames = true,
                UnicodeOnDisk = true,
                PersistentAcls = false,
                ReparsePoints = false,
                NamedStreams = false,
                ExtendedAttributes = false,
                FileInfoTimeout = 1000,
                DirInfoTimeout = 1000,
                VolumeInfoTimeout = 1000,
            };
            var status = host.Mount(target, null, true, 0);
            if (status != 0)
            {
                try { host.Dispose(); } catch { }
                try { fs.Dispose(); } catch { }
                throw new InvalidOperationException($"挂载失败（NTSTATUS 0x{status:X8}）");
            }
            var mountPoint = target;
            try
            {
                var reported = host.MountPoint();
                if (!string.IsNullOrWhiteSpace(reported)) mountPoint = reported.TrimEnd('\\');
            }
            catch
            {
                /* 读取实际挂载点失败时使用目标盘符 */
            }
            _mounts[target] = new NetdiskMountedDrive { Drive = target, Host = host, FileSystem = fs };
            return mountPoint;
        }
    }

    public bool Unmount(string drive)
    {
        var target = NormalizeDrive(drive);
        NetdiskMountedDrive? mounted;
        lock (_gate)
        {
            if (!_mounts.TryGetValue(target, out mounted)) return false;
            _mounts.Remove(target);
        }
        try { mounted.Host.Unmount(); } catch { }
        try { mounted.Host.Dispose(); } catch { }
        try { mounted.FileSystem.Dispose(); } catch { }
        return true;
    }

    public void UnmountAll()
    {
        List<NetdiskMountedDrive> items;
        lock (_gate)
        {
            items = _mounts.Values.ToList();
            _mounts.Clear();
        }
        foreach (var mounted in items)
        {
            try { mounted.Host.Unmount(); } catch { }
            try { mounted.Host.Dispose(); } catch { }
            try { mounted.FileSystem.Dispose(); } catch { }
        }
    }

    public void Dispose() => UnmountAll();

    private static string NormalizeDrive(string drive)
    {
        var text = (drive ?? "").Trim().TrimEnd('\\').TrimEnd(':').ToUpperInvariant();
        if (text.Length != 1 || text[0] < 'A' || text[0] > 'Z')
        {
            throw new ArgumentException("盘符格式不正确，例如 X:");
        }
        if (text == "A" || text == "B" || text == "C")
        {
            throw new ArgumentException("不能挂载到系统盘符 A: / B: / C:");
        }
        return text + ":";
    }
}

/// <summary>
/// 基于 WinFsp 的只读/可写用户态文件系统：映射工作台百度网盘应用目录（/apps/产品名称）。
/// 读取按需下载缓存到本地，写入先落本地临时文件，Flush/Cleanup 时通过分片上传回网盘。
/// </summary>
internal sealed class NetdiskFileSystem : FileSystemBase, IDisposable
{
    private const uint FileAttributeDirectory = 0x10;
    private const uint FileAttributeNormal = 0x80;
    private const uint FileAttributeArchive = 0x20;
    private const uint FileAttributeReadOnly = 0x01;

    private readonly JtApiClient _api;
    private readonly string _cacheDir;
    private readonly object _metaLock = new();
    private readonly Dictionary<string, MetadataEntry> _metaCache = new(StringComparer.OrdinalIgnoreCase);
    private readonly ConcurrentDictionary<string, string> _readCacheFiles = new(StringComparer.OrdinalIgnoreCase);
    private readonly byte[] _securityDescriptor;
    private FileSystemHost? _host;
    private bool _disposed;

    private sealed class MetadataEntry
    {
        public NetdiskItem Item { get; set; } = new();
        public DateTime FetchedAt { get; set; }
        public long Sequence { get; set; }
    }

    private sealed class Handle
    {
        public string Path = "";
        public string Name = "";
        public bool IsDir;
        public bool ExistsOnNetdisk;
        public long Size;
        public DateTime CreatedUtc = DateTime.UtcNow;
        public DateTime LastWriteUtc = DateTime.UtcNow;
        public DateTime LastAccessUtc = DateTime.UtcNow;
        public DateTime ChangeUtc = DateTime.UtcNow;
        public string? WriteTemp;
        public string? ReadFile;
        public bool Dirty;
        public bool DeleteRequested;
        public string? LastError;
    }

    private sealed class DirEnumerator
    {
        public List<(string Name, NetdiskItem? Item, bool IsCurrent, bool IsParent)> Entries = new();
        public int Index;
    }

    private sealed class NetdiskMountException : Exception
    {
        public int Status { get; }
        public NetdiskMountException(int status, string message) : base(message) { Status = status; }
    }

    public NetdiskFileSystem(JtApiClient api)
    {
        _api = api;
        var baseDir = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        if (string.IsNullOrWhiteSpace(baseDir)) baseDir = Path.GetTempPath();
        _cacheDir = Path.Combine(baseDir, "JtWorkbench", "netdisk-mount");
        Directory.CreateDirectory(_cacheDir);
        var descriptor = new RawSecurityDescriptor("O:BAG:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;WD)");
        _securityDescriptor = new byte[descriptor.BinaryLength];
        descriptor.GetBinaryForm(_securityDescriptor, 0);
    }

    public override int Init(object Host)
    {
        _host = (FileSystemHost)Host;
        return STATUS_SUCCESS;
    }

    public override int ExceptionHandler(Exception ex)
    {
        if (ex is AggregateException agg && agg.InnerException != null) ex = agg.InnerException;
        if (ex is NetdiskMountException mount) return mount.Status;
        if (ex is UnauthorizedException) return STATUS_ACCESS_DENIED;
        if (ex is FileNotFoundException || ex is DirectoryNotFoundException) return STATUS_OBJECT_NAME_NOT_FOUND;
        if (ex is IOException) return STATUS_UNEXPECTED_IO_ERROR;
        return STATUS_UNEXPECTED_IO_ERROR;
    }

    public override int GetVolumeInfo(out VolumeInfo VolumeInfo)
    {
        VolumeInfo = default;
        VolumeInfo.TotalSize = 1024UL * 1024 * 1024 * 1024;
        VolumeInfo.FreeSize = 512UL * 1024 * 1024 * 1024;
        VolumeInfo.SetVolumeLabel("网盘");
        return STATUS_SUCCESS;
    }

    public override int GetSecurityByName(string FileName, out uint FileAttributes, ref byte[] SecurityDescriptor)
    {
        FileAttributes = 0;
        try
        {
            var rel = ToRelativePath(FileName);
            if (rel.Length == 0)
            {
                FileAttributes = FileAttributeDirectory;
            }
            else
            {
                var item = GetItem(rel, refresh: false, requireExists: true);
                FileAttributes = item.IsDir ? FileAttributeDirectory : FileAttributeNormal;
            }
            if (SecurityDescriptor != null) SecurityDescriptor = _securityDescriptor;
            return STATUS_SUCCESS;
        }
        catch (NetdiskMountException ex)
        {
            return ex.Status;
        }
    }

    public override int GetSecurity(object FileNode, object FileDesc, ref byte[] SecurityDescriptor)
    {
        SecurityDescriptor = _securityDescriptor;
        return STATUS_SUCCESS;
    }

    public override int SetSecurity(object FileNode, object FileDesc, AccessControlSections Sections, byte[] SecurityDescriptor)
    {
        return STATUS_SUCCESS;
    }

    public override int GetFileInfo(object FileNode, object FileDesc, out FileInfo FileInfo)
    {
        FileInfo = default;
        if (FileNode is not Handle handle)
        {
            return STATUS_INVALID_HANDLE;
        }
        try
        {
            if (handle.WriteTemp != null && File.Exists(handle.WriteTemp))
            {
                handle.Size = new System.IO.FileInfo(handle.WriteTemp).Length;
                FillFileInfo(handle, out var writeInfo);
                FileInfo = writeInfo;
                return STATUS_SUCCESS;
            }
            if (!handle.IsDir)
            {
                try
                {
                    var item = GetItem(handle.Path, refresh: false, requireExists: false);
                    if (item != null)
                    {
                        handle.Size = item.Size;
                        if (item.MTime is { } mtime)
                        {
                            var utc = DateTimeOffset.FromUnixTimeMilliseconds(mtime).UtcDateTime;
                            handle.LastWriteUtc = utc;
                            handle.LastAccessUtc = utc;
                            handle.ChangeUtc = utc;
                        }
                    }
                }
                catch
                {
                    /* 使用句柄缓存信息 */
                }
            }
            FillFileInfo(handle, out var fileInfo);
            FileInfo = fileInfo;
            return STATUS_SUCCESS;
        }
        catch (Exception ex)
        {
            return ExceptionHandler(ex);
        }
    }

    public override int Open(
        string FileName,
        uint CreateOptions,
        uint GrantedAccess,
        out object FileNode,
        out object FileDesc,
        out FileInfo FileInfo,
        out string NormalizedName)
    {
        FileNode = default!;
        FileDesc = default!;
        FileInfo = default;
        NormalizedName = default!;
        try
        {
            var rel = ToRelativePath(FileName);
            NetdiskItem item;
            if (rel.Length == 0)
            {
                item = new NetdiskItem { Path = "", Name = "", IsDir = true };
            }
            else
            {
                item = GetItem(rel, refresh: true, requireExists: true);
            }
            var handle = NewHandle(item, item.Name);
            NormalizedName = "\\" + rel.Replace('/', '\\');
            FileNode = handle;
            FileDesc = handle;
            FillFileInfo(handle, out FileInfo);
            return STATUS_SUCCESS;
        }
        catch (Exception ex)
        {
            return ExceptionHandler(ex);
        }
    }

    public override int Create(
        string FileName,
        uint CreateOptions,
        uint GrantedAccess,
        uint FileAttributes,
        byte[] SecurityDescriptor,
        ulong AllocationSize,
        out object FileNode,
        out object FileDesc,
        out FileInfo FileInfo,
        out string NormalizedName)
    {
        FileNode = default!;
        FileDesc = default!;
        FileInfo = default;
        NormalizedName = default!;
        try
        {
            var rel = ToRelativePath(FileName);
            if (rel.Length == 0) return STATUS_OBJECT_NAME_COLLISION;
            var parent = ParentOf(rel);
            var name = NameOf(rel);
            if (GetItem(rel, refresh: false, requireExists: false) != null) return STATUS_OBJECT_NAME_COLLISION;
            if (parent.Length > 0)
            {
                var parentItem = GetItem(parent, refresh: false, requireExists: false);
                if (parentItem == null) return STATUS_OBJECT_PATH_NOT_FOUND;
                if (!parentItem.IsDir) return STATUS_NOT_A_DIRECTORY;
            }
            var isDir = (FileAttributes & FileAttributeDirectory) != 0 || (CreateOptions & FILE_DIRECTORY_FILE) != 0;
            NormalizedName = "\\" + rel.Replace('/', '\\');
            if (isDir)
            {
                var created = _api.CreateNetdiskFolderAsync(parent, name).GetAwaiter().GetResult();
                InvalidatePath(parent);
                var handle = NewHandle(created, name);
                handle.IsDir = true;
                FileNode = handle;
                FileDesc = handle;
                FillFileInfo(handle, out FileInfo);
                return STATUS_SUCCESS;
            }
            var temp = Path.Combine(_cacheDir, "w-" + Guid.NewGuid().ToString("N") + ".tmp");
            using (File.Create(temp)) { }
            var fileHandle = new Handle
            {
                Path = rel,
                Name = name,
                IsDir = false,
                ExistsOnNetdisk = false,
                Size = 0,
                WriteTemp = temp,
                Dirty = true,
            };
            FileNode = fileHandle;
            FileDesc = fileHandle;
            FillFileInfo(fileHandle, out FileInfo);
            return STATUS_SUCCESS;
        }
        catch (Exception ex)
        {
            return ExceptionHandler(ex);
        }
    }

    public override int Overwrite(
        object FileNode,
        object FileDesc,
        uint FileAttributes,
        bool ReplaceFileAttributes,
        ulong AllocationSize,
        out FileInfo FileInfo)
    {
        FileInfo = default;
        if (FileNode is not Handle handle) return STATUS_INVALID_HANDLE;
        try
        {
            if (handle.IsDir) return STATUS_FILE_IS_A_DIRECTORY;
            EnsureWritable(handle, reset: true);
            handle.Dirty = true;
            FillFileInfo(handle, out FileInfo);
            return STATUS_SUCCESS;
        }
        catch (Exception ex)
        {
            return ExceptionHandler(ex);
        }
    }

    public override void Cleanup(object FileNode, object FileDesc, string FileName, uint Flags)
    {
        if (FileNode is not Handle handle) return;
        try
        {
            if (handle.IsDir)
            {
                if ((Flags & CleanupDelete) != 0 && handle.Path.Length > 0)
                {
                    _api.DeleteNetdiskAsync(new[] { handle.Path }).GetAwaiter().GetResult();
                    InvalidatePath(ParentOf(handle.Path));
                    InvalidatePath(handle.Path);
                }
                return;
            }
            if ((Flags & CleanupDelete) != 0)
            {
                handle.Dirty = false;
                if (handle.ExistsOnNetdisk)
                {
                    _api.DeleteNetdiskAsync(new[] { handle.Path }).GetAwaiter().GetResult();
                    InvalidatePath(ParentOf(handle.Path));
                    InvalidatePath(handle.Path);
                    InvalidateReadCache(handle.Path);
                }
                return;
            }
            if (handle.Dirty || (handle.WriteTemp != null && handle.ExistsOnNetdisk && FileLength(handle.WriteTemp) != handle.Size))
            {
                TryFlushToNetdisk(handle);
            }
        }
        catch (Exception ex)
        {
            handle.LastError = ex.Message;
        }
    }

    public override void Close(object FileNode, object FileDesc)
    {
        if (FileNode is not Handle handle) return;
        if (handle.WriteTemp != null)
        {
            try { if (File.Exists(handle.WriteTemp)) File.Delete(handle.WriteTemp); } catch { }
        }
        if (handle.ReadFile != null && !handle.ExistsOnNetdisk)
        {
            // 仅新建句柄的临时只读文件在关闭时清理；共享缓存文件保留
        }
        handle.WriteTemp = null;
    }

    public override int Read(object FileNode, object FileDesc, IntPtr Buffer, ulong Offset, uint Length, out uint BytesTransferred)
    {
        BytesTransferred = 0;
        if (FileNode is not Handle handle) return STATUS_INVALID_HANDLE;
        try
        {
            if (handle.IsDir) return STATUS_FILE_IS_A_DIRECTORY;
            if (Length == 0) return STATUS_SUCCESS;
            string source;
            if (handle.WriteTemp != null && File.Exists(handle.WriteTemp))
            {
                source = handle.WriteTemp;
            }
            else
            {
                source = EnsureReadFile(handle);
            }
            var length = new System.IO.FileInfo(source).Length;
            handle.Size = length;
            if (Offset >= (ulong)length)
            {
                return STATUS_END_OF_FILE;
            }
            var available = (uint)Math.Min(Length, (ulong)length - Offset);
            using var stream = new FileStream(source, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            stream.Seek((long)Offset, SeekOrigin.Begin);
            var temp = new byte[available];
            var read = 0;
            while (read < available)
            {
                var count = stream.Read(temp, read, (int)available - read);
                if (count <= 0) break;
                read += count;
            }
            if (read > 0) Marshal.Copy(temp, 0, Buffer, read);
            BytesTransferred = (uint)read;
            return read > 0 ? STATUS_SUCCESS : STATUS_END_OF_FILE;
        }
        catch (Exception ex)
        {
            return ExceptionHandler(ex);
        }
    }

    public override int Write(
        object FileNode,
        object FileDesc,
        IntPtr Buffer,
        ulong Offset,
        uint Length,
        bool WriteToEndOfFile,
        bool ConstrainedIo,
        out uint BytesTransferred,
        out FileInfo FileInfo)
    {
        BytesTransferred = 0;
        FileInfo = default;
        if (FileNode is not Handle handle) return STATUS_INVALID_HANDLE;
        try
        {
            if (handle.IsDir) return STATUS_FILE_IS_A_DIRECTORY;
            EnsureWritable(handle, reset: false);
            var temp = handle.WriteTemp!;
            using var stream = new FileStream(temp, FileMode.Open, FileAccess.ReadWrite, FileShare.ReadWrite | FileShare.Delete);
            var position = WriteToEndOfFile ? stream.Length : (long)Offset;
            if (ConstrainedIo && position >= stream.Length)
            {
                BytesTransferred = 0;
                FillFileInfo(handle, out FileInfo);
                return STATUS_SUCCESS;
            }
            var data = new byte[Length];
            if (Length > 0) Marshal.Copy(Buffer, data, 0, (int)Length);
            var writeLen = Length;
            if (ConstrainedIo && position + writeLen > stream.Length)
            {
                writeLen = (uint)Math.Max(0, stream.Length - position);
            }
            stream.Seek(position, SeekOrigin.Begin);
            stream.Write(data, 0, (int)writeLen);
            stream.SetLength(Math.Max(stream.Length, position + writeLen));
            handle.Size = stream.Length;
            handle.LastWriteUtc = DateTime.UtcNow;
            handle.ChangeUtc = handle.LastWriteUtc;
            handle.Dirty = true;
            BytesTransferred = writeLen;
            FillFileInfo(handle, out FileInfo);
            return STATUS_SUCCESS;
        }
        catch (Exception ex)
        {
            return ExceptionHandler(ex);
        }
    }

    public override int Flush(object FileNode, object FileDesc, out FileInfo FileInfo)
    {
        FileInfo = default;
        if (FileNode == null)
        {
            return STATUS_SUCCESS;
        }
        if (FileNode is not Handle handle) return STATUS_INVALID_HANDLE;
        try
        {
            if (!handle.IsDir && handle.Dirty && handle.WriteTemp != null)
            {
                TryFlushToNetdisk(handle);
            }
            FillFileInfo(handle, out FileInfo);
            return STATUS_SUCCESS;
        }
        catch (Exception ex)
        {
            return ExceptionHandler(ex);
        }
    }

    public override int SetFileSize(object FileNode, object FileDesc, ulong NewSize, bool SetAllocationSize, out FileInfo FileInfo)
    {
        FileInfo = default;
        if (FileNode is not Handle handle) return STATUS_INVALID_HANDLE;
        try
        {
            if (handle.IsDir) return STATUS_FILE_IS_A_DIRECTORY;
            if (SetAllocationSize && NewSize <= (ulong)Math.Max(0, handle.Size)) return GetFileInfo(FileNode, FileDesc, out FileInfo);
            EnsureWritable(handle, reset: false);
            using (var stream = new FileStream(handle.WriteTemp!, FileMode.Open, FileAccess.ReadWrite, FileShare.ReadWrite | FileShare.Delete))
            {
                stream.SetLength((long)NewSize);
                handle.Size = stream.Length;
            }
            handle.LastWriteUtc = DateTime.UtcNow;
            handle.Dirty = true;
            FillFileInfo(handle, out FileInfo);
            return STATUS_SUCCESS;
        }
        catch (Exception ex)
        {
            return ExceptionHandler(ex);
        }
    }

    public override int SetBasicInfo(
        object FileNode,
        object FileDesc,
        uint FileAttributes,
        ulong CreationTime,
        ulong LastAccessTime,
        ulong LastWriteTime,
        ulong ChangeTime,
        out FileInfo FileInfo)
    {
        FileInfo = default;
        if (FileNode is not Handle handle) return STATUS_INVALID_HANDLE;
        try
        {
            if (CreationTime != 0) handle.CreatedUtc = DateTime.FromFileTimeUtc((long)CreationTime);
            if (LastAccessTime != 0) handle.LastAccessUtc = DateTime.FromFileTimeUtc((long)LastAccessTime);
            if (LastWriteTime != 0)
            {
                handle.LastWriteUtc = DateTime.FromFileTimeUtc((long)LastWriteTime);
                if (handle.WriteTemp != null && File.Exists(handle.WriteTemp))
                {
                    try { File.SetLastWriteTimeUtc(handle.WriteTemp, handle.LastWriteUtc); } catch { }
                }
            }
            if (ChangeTime != 0) handle.ChangeUtc = DateTime.FromFileTimeUtc((long)ChangeTime);
            FillFileInfo(handle, out FileInfo);
            return STATUS_SUCCESS;
        }
        catch (Exception ex)
        {
            return ExceptionHandler(ex);
        }
    }

    public override int CanDelete(object FileNode, object FileDesc, string FileName)
    {
        if (FileNode is not Handle handle) return STATUS_INVALID_HANDLE;
        if (!handle.IsDir) return STATUS_SUCCESS;
        try
        {
            var entries = _api.GetNetdiskListAsync(handle.Path).GetAwaiter().GetResult();
            return entries.Count == 0 ? STATUS_SUCCESS : STATUS_DIRECTORY_NOT_EMPTY;
        }
        catch (Exception ex)
        {
            return ExceptionHandler(ex);
        }
    }

    public override int Rename(object FileNode, object FileDesc, string FileName, string NewFileName, bool ReplaceIfExists)
    {
        if (FileNode is not Handle handle) return STATUS_INVALID_HANDLE;
        try
        {
            var oldRel = ToRelativePath(FileName);
            var newRel = ToRelativePath(NewFileName);
            if (oldRel.Length == 0 || newRel.Length == 0) return STATUS_INVALID_PARAMETER;
            if (!string.Equals(ParentOf(oldRel), ParentOf(newRel), StringComparison.OrdinalIgnoreCase))
            {
                return STATUS_NOT_SUPPORTED;
            }
            if (string.Equals(oldRel, newRel, StringComparison.OrdinalIgnoreCase))
            {
                handle.Path = newRel;
                handle.Name = NameOf(newRel);
                return STATUS_SUCCESS;
            }
            var newName = NameOf(newRel);
            var existing = GetItem(newRel, refresh: false, requireExists: false);
            if (existing != null)
            {
                if (!ReplaceIfExists) return STATUS_OBJECT_NAME_COLLISION;
                if (existing.IsDir) return STATUS_ACCESS_DENIED;
                if (existing.Path != handle.Path)
                {
                    _api.DeleteNetdiskAsync(new[] { newRel }).GetAwaiter().GetResult();
                }
            }
            if (handle.WriteTemp != null && File.Exists(handle.WriteTemp) && handle.Dirty)
            {
                if (handle.ExistsOnNetdisk)
                {
                    TryFlushToNetdisk(handle);
                    if (!string.IsNullOrEmpty(handle.LastError))
                    {
                        throw new IOException(handle.LastError);
                    }
                }
            }
            if (handle.ExistsOnNetdisk)
            {
                var renamed = _api.RenameNetdiskAsync(oldRel, newName).GetAwaiter().GetResult();
                handle.Path = renamed.Path;
                handle.Name = renamed.Name;
            }
            else
            {
                // 新建文件尚未上传到网盘：直接记录新路径，关闭/刷新时按新名称上传
                handle.Path = newRel;
                handle.Name = newName;
            }
            InvalidatePath(ParentOf(oldRel));
            InvalidatePath(oldRel);
            InvalidatePath(ParentOf(newRel));
            InvalidatePath(newRel);
            InvalidateReadCache(oldRel);
            return STATUS_SUCCESS;
        }
        catch (Exception ex)
        {
            return ExceptionHandler(ex);
        }
    }

    public override int SetDelete(object FileNode, object FileDesc, string FileName, bool DeleteFile)
    {
        if (FileNode is Handle handle) handle.DeleteRequested = DeleteFile;
        return STATUS_SUCCESS;
    }

    public override bool ReadDirectoryEntry(
        object FileNode,
        object FileDesc,
        string Pattern,
        string Marker,
        ref object Context,
        out string FileName,
        out FileInfo FileInfo)
    {
        FileName = default!;
        FileInfo = default;
        if (FileNode is not Handle handle || !handle.IsDir) return false;
        try
        {
            DirEnumerator? enumerator;
            if (Context is DirEnumerator existing)
            {
                enumerator = existing;
            }
            else
            {
                enumerator = new DirEnumerator();
                var entries = _api.GetNetdiskListAsync(handle.Path).GetAwaiter().GetResult();
                if (handle.Path.Length > 0)
                {
                    enumerator.Entries.Add((".", null, true, false));
                    enumerator.Entries.Add(("..", null, false, true));
                }
                foreach (var item in entries.OrderBy(item => item.Name, StringComparer.OrdinalIgnoreCase))
                {
                    enumerator.Entries.Add((item.Name, item, false, false));
                }
                if (!string.IsNullOrEmpty(Marker))
                {
                    while (enumerator.Index < enumerator.Entries.Count &&
                           string.Compare(enumerator.Entries[enumerator.Index].Name, Marker, StringComparison.OrdinalIgnoreCase) <= 0)
                    {
                        enumerator.Index++;
                    }
                }
                Context = enumerator;
            }
            while (enumerator.Index < enumerator.Entries.Count)
            {
                var entry = enumerator.Entries[enumerator.Index++];
                FileName = entry.Name;
                if (entry.IsCurrent)
                {
                    FillFileInfo(handle, out FileInfo);
                }
                else if (entry.IsParent)
                {
                    var parent = ParentOf(handle.Path);
                    var parentItem = parent.Length == 0 ? new NetdiskItem { Path = "", IsDir = true } : GetItem(parent, false, false) ?? new NetdiskItem { Path = parent, IsDir = true };
                    var parentHandle = new Handle
                    {
                        Path = parent,
                        Name = parentItem.Name,
                        IsDir = true,
                        ExistsOnNetdisk = true,
                        Size = 0,
                    };
                    FillFileInfo(parentHandle, out FileInfo);
                }
                else
                {
                    var entryHandle = NewHandle(entry.Item!, entry.Name);
                    FillFileInfo(entryHandle, out FileInfo);
                }
                return true;
            }
            FileName = default!;
            FileInfo = default;
            return false;
        }
        catch
        {
            return false;
        }
    }

    private Handle NewHandle(NetdiskItem item, string name)
    {
        var mtime = item.MTime is { } ms ? DateTimeOffset.FromUnixTimeMilliseconds(ms).UtcDateTime : DateTime.UtcNow;
        return new Handle
        {
            Path = item.Path,
            Name = name ?? item.Name ?? "",
            IsDir = item.IsDir,
            ExistsOnNetdisk = true,
            Size = item.Size,
            CreatedUtc = mtime,
            LastWriteUtc = mtime,
            LastAccessUtc = mtime,
            ChangeUtc = mtime,
        };
    }

    private void FillFileInfo(Handle handle, out FileInfo info)
    {
        info = default;
        info.FileAttributes = handle.IsDir ? FileAttributeDirectory : FileAttributeArchive;
        if (!handle.IsDir && handle.WriteTemp != null && File.Exists(handle.WriteTemp))
        {
            handle.Size = new System.IO.FileInfo(handle.WriteTemp).Length;
        }
        info.FileSize = handle.IsDir ? 0UL : (ulong)Math.Max(0, handle.Size);
        info.AllocationSize = handle.IsDir ? 0UL : (ulong)((handle.Size + 4095) / 4096 * 4096);
        info.CreationTime = (ulong)handle.CreatedUtc.ToFileTimeUtc();
        info.LastAccessTime = (ulong)handle.LastAccessUtc.ToFileTimeUtc();
        info.LastWriteTime = (ulong)handle.LastWriteUtc.ToFileTimeUtc();
        info.ChangeTime = (ulong)handle.ChangeUtc.ToFileTimeUtc();
        info.IndexNumber = (uint)(handle.Path.GetHashCode() & 0x7FFFFFFF);
        info.HardLinks = 1;
    }

    private NetdiskItem GetItem(string rel, bool refresh, bool requireExists)
    {
        var normalized = NormalizeRelative(rel);
        if (normalized.Length == 0)
        {
            return new NetdiskItem { Path = "", Name = "", IsDir = true };
        }
        if (!refresh)
        {
            lock (_metaLock)
            {
                if (_metaCache.TryGetValue(normalized, out var cached) && (DateTime.UtcNow - cached.FetchedAt).TotalSeconds < 2)
                {
                    return cached.Item;
                }
            }
        }
        var item = _api.GetNetdiskStatAsync(normalized).GetAwaiter().GetResult();
        if (item == null)
        {
            lock (_metaLock) _metaCache.Remove(normalized);
            if (requireExists) throw new NetdiskMountException(STATUS_OBJECT_NAME_NOT_FOUND, "文件不存在：" + normalized);
            return null!;
        }
        lock (_metaLock)
        {
            _metaCache[normalized] = new MetadataEntry { Item = item, FetchedAt = DateTime.UtcNow };
        }
        return item;
    }

    private void InvalidatePath(string path)
    {
        if (string.IsNullOrEmpty(path)) return;
        lock (_metaLock)
        {
            _metaCache.Remove(path);
        }
    }

    private string EnsureReadFile(Handle handle)
    {
        if (!string.IsNullOrEmpty(handle.ReadFile) && File.Exists(handle.ReadFile)) return handle.ReadFile!;
        var cacheKey = handle.Path;
        if (_readCacheFiles.TryGetValue(cacheKey, out var existing) && File.Exists(existing))
        {
            handle.ReadFile = existing;
            return existing;
        }
        string safeName;
        using (var sha1 = SHA1.Create())
        {
            safeName = BitConverter.ToString(sha1.ComputeHash(Encoding.UTF8.GetBytes(handle.Path))).Replace("-", "").ToLowerInvariant();
        }
        var target = Path.Combine(_cacheDir, "r-" + safeName + ".bin");
        if (!File.Exists(target))
        {
            var tmp = target + "." + Environment.CurrentManagedThreadId + ".tmp";
            _api.DownloadNetdiskToFileAsync(handle.Path, tmp).GetAwaiter().GetResult();
            if (File.Exists(target)) File.Delete(target);
            File.Move(tmp, target);
        }
        _readCacheFiles[cacheKey] = target;
        handle.ReadFile = target;
        return target;
    }

    private void InvalidateReadCache(string rel)
    {
        if (string.IsNullOrEmpty(rel)) return;
        if (_readCacheFiles.TryRemove(rel, out var file))
        {
            try { if (File.Exists(file)) File.Delete(file); } catch { }
        }
    }

    private void EnsureWritable(Handle handle, bool reset)
    {
        if (reset)
        {
            if (handle.WriteTemp == null)
            {
                handle.WriteTemp = Path.Combine(_cacheDir, "w-" + Guid.NewGuid().ToString("N") + ".tmp");
            }
            using (File.Create(handle.WriteTemp)) { }
            handle.Size = 0;
            handle.Dirty = true;
            return;
        }
        if (handle.WriteTemp != null && File.Exists(handle.WriteTemp)) return;
        var temp = Path.Combine(_cacheDir, "w-" + Guid.NewGuid().ToString("N") + ".tmp");
        if (handle.ExistsOnNetdisk)
        {
            try
            {
                var source = EnsureReadFile(handle);
                File.Copy(source, temp, true);
            }
            catch
            {
                using (File.Create(temp)) { }
            }
        }
        else
        {
            using (File.Create(temp)) { }
        }
        handle.WriteTemp = temp;
    }

    private void TryFlushToNetdisk(Handle handle)
    {
        if (handle.WriteTemp == null || !File.Exists(handle.WriteTemp)) return;
        var length = new System.IO.FileInfo(handle.WriteTemp).Length;
        handle.Size = length;
        if (length == 0 && !handle.ExistsOnNetdisk)
        {
            handle.Dirty = false;
            return;
        }
        var parent = ParentOf(handle.Path);
        var name = NameOf(handle.Path);
        try
        {
            _api.UploadNetdiskFileAsync(
                parent,
                handle.WriteTemp,
                overwrite: handle.ExistsOnNetdisk || GetItem(handle.Path, false, false) != null,
                uploadName: name).GetAwaiter().GetResult();
            handle.Dirty = false;
            handle.ExistsOnNetdisk = true;
            handle.LastError = null;
            InvalidatePath(parent);
            InvalidatePath(handle.Path);
            InvalidateReadCache(handle.Path);
        }
        catch (Exception ex)
        {
            handle.LastError = ex.Message;
        }
    }

    private static long FileLength(string? path)
    {
        try
        {
            return !string.IsNullOrEmpty(path) && File.Exists(path) ? new System.IO.FileInfo(path!).Length : 0;
        }
        catch
        {
            return 0;
        }
    }

    private static string NormalizeRelative(string rel)
    {
        var text = (rel ?? "").Replace('\\', '/').Trim();
        while (text.StartsWith("/", StringComparison.Ordinal)) text = text.Substring(1);
        while (text.EndsWith("/", StringComparison.Ordinal)) text = text.Substring(0, text.Length - 1);
        return text;
    }

    private static string ToRelativePath(string fileName)
    {
        var text = (fileName ?? "").TrimStart('\\');
        return NormalizeRelative(text);
    }

    private static string ParentOf(string rel)
    {
        var idx = rel.LastIndexOf('/');
        return idx < 0 ? "" : rel.Substring(0, idx);
    }

    private static string NameOf(string rel)
    {
        var idx = rel.LastIndexOf('/');
        return idx < 0 ? rel : rel.Substring(idx + 1);
    }

    public override int GetDirInfoByName(
        object ParentNode,
        object FileDesc,
        string FileName,
        out string NormalizedName,
        out FileInfo FileInfo)
    {
        NormalizedName = default!;
        FileInfo = default;
        if (ParentNode is not Handle parent) return STATUS_INVALID_PARAMETER;
        try
        {
            var name = (FileName ?? "").Trim();
            var rel = parent.Path.Length == 0 ? name : parent.Path + "/" + name;
            var item = GetItem(rel, refresh: true, requireExists: false);
            if (item == null) return STATUS_OBJECT_NAME_NOT_FOUND;
            var handle = NewHandle(item, name);
            NormalizedName = name;
            FillFileInfo(handle, out FileInfo);
            return STATUS_SUCCESS;
        }
        catch (Exception ex)
        {
            return ExceptionHandler(ex);
        }
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        foreach (var file in _readCacheFiles.Values)
        {
            try { if (File.Exists(file)) File.Delete(file); } catch { }
        }
        _readCacheFiles.Clear();
    }
}
