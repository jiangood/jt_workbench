using JtWorkbench.Core;
using Xunit;

namespace JtWorkbench.Core.Tests;

public class NetdiskBookTests
{
    [Fact]
    public void DetectsEpubNames()
    {
        Assert.True(NetdiskBookHelper.IsEpubName("星球.epub"));
        Assert.True(NetdiskBookHelper.IsEpubName("BOOK.EPUB"));
        Assert.False(NetdiskBookHelper.IsEpubName(".hidden.epub"));
        Assert.False(NetdiskBookHelper.IsEpubName("星球.pdf"));
    }

    [Fact]
    public void BuildsStableBookItemForNetdiskEpub()
    {
        var item = new NetdiskItem
        {
            Path = "知识星球/测试星球.epub",
            Name = "测试星球.epub",
            IsDir = false,
            Size = 1234,
            MTime = 1700000000000,
            UpdateTime = "2026-12-20 10:00:00",
        };
        var book = NetdiskBookHelper.ToEpubBookItem(item);
        Assert.Equal("测试星球", book.Title);
        Assert.Equal("epub", book.Format);
        Assert.Equal("知识星球/测试星球.epub", book.NetdiskPath);
        Assert.Equal(NetdiskBookHelper.IdForPath(item.Path), book.Id);
        Assert.StartsWith("netdisk-", book.Id);
        Assert.NotEqual(NetdiskBookHelper.IdForPath("知识星球/星球二.epub"), book.Id);
    }
}
