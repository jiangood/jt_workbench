using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Windows.Forms;

namespace JtWorkbench.App;

internal static class Icons
{
    public const string Search = "\uE721";
    public const string Add = "\uE710";
    public const string Edit = "\uE70F";
    public const string Delete = "\uE74D";
    public const string Cancel = "\uE711";
    public const string More = "\uE712";
    public const string Settings = "\uE713";
    public const string Refresh = "\uE72C";
    public const string Save = "\uE74E";
    public const string Lock = "\uE72E";
    public const string Unlock = "\uE785";
    public const string Star = "\uE734";
    public const string StarFilled = "\uE735";
    public const string Folder = "\uE8B7";
    public const string Cloud = "\uE753";
    public const string Note = "\uE7C3";
    public const string Library = "\uE8F1";
    public const string Music = "\uE768";
    public const string Reminder = "\uE787";
    public const string Restore = "\uE7A7";
    public const string Play = "\uE768";
    public const string Pause = "\uE769";
    public const string Previous = "\uE892";
    public const string Next = "\uE893";
    public const string Download = "\uE896";
    public const string Upload = "\uE898";
    public const string Image = "\uE8B9";
    public const string Export = "\uEDE1";
    public const string Preview = "\uE7B3";
    public const string Warning = "\uE7BA";
    public const string Error = "\uE783";
    public const string Info = "\uE946";
    public const string Check = "\uE73E";
    public const string Clock = "\uE823";
}

internal sealed class CardPanel : Panel
{
    public int CornerRadius { get; set; } = 10;
    public Color SurfaceColor { get; set; } = Theme.Surface;
    public Color BorderColor { get; set; } = Theme.Border;
    public bool ShowBorder { get; set; } = true;

    public CardPanel()
    {
        SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw | ControlStyles.UserPaint, true);
        BackColor = Theme.Background;
        Padding = new Padding(1);
    }

    protected override void OnPaintBackground(PaintEventArgs e)
    {
        var g = e.Graphics;
        g.SmoothingMode = SmoothingMode.AntiAlias;
        var parentColor = Parent?.BackColor ?? Theme.Background;
        using (var bg = new SolidBrush(parentColor)) g.FillRectangle(bg, ClientRectangle);
        var rect = new RectangleF(0.5f, 0.5f, Math.Max(1f, Width - 1f), Math.Max(1f, Height - 1f));
        Theme.DrawRounded(g, rect, CornerRadius, SurfaceColor, ShowBorder ? BorderColor : SurfaceColor, 1f);
    }
}

internal sealed class SearchBox : UserControl
{
    private readonly TextBox _input;
    private readonly Label _glyph;
    private readonly Button _clear;
    private bool _focused;

    public event EventHandler? SearchRequested;
    public event EventHandler? InputTextChanged;

    public SearchBox(string placeholder = "搜索")
    {
        SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer |
                 ControlStyles.ResizeRedraw | ControlStyles.SupportsTransparentBackColor, true);
        BackColor = Theme.Background;
        Height = 36;
        TabStop = false;

        _glyph = new Label
        {
            Text = Icons.Search,
            Font = new Font("Segoe MDL2 Assets", 10f),
            ForeColor = Theme.Muted,
            BackColor = Color.Transparent,
            AutoSize = false,
            TextAlign = ContentAlignment.MiddleCenter,
            Cursor = Cursors.IBeam,
        };
        _input = new TextBox
        {
            BorderStyle = BorderStyle.None,
            BackColor = Theme.Surface,
            ForeColor = Theme.Text,
            Font = Theme.BaseFont,
            AccessibleName = placeholder,
            TabIndex = 0,
        };
        Theme.SetPlaceholder(_input, placeholder);
        _clear = new Button
        {
            Text = Icons.Cancel,
            Font = new Font("Segoe MDL2 Assets", 8.5f),
            FlatStyle = FlatStyle.Flat,
            BackColor = Theme.Surface,
            ForeColor = Theme.Muted,
            TabStop = true,
            Visible = false,
            Cursor = Cursors.Hand,
            AccessibleName = "清空搜索",
            Padding = new Padding(0),
        };
        _clear.FlatAppearance.BorderSize = 0;
        _clear.FlatAppearance.MouseOverBackColor = Theme.SurfaceHover;
        _clear.FlatAppearance.MouseDownBackColor = Theme.SurfaceAlt;
        Theme.Tips.SetToolTip(_clear, "清空搜索");

        Controls.AddRange(new Control[] { _glyph, _input, _clear });

        _input.TextChanged += (_, _) =>
        {
            var hasText = _input.Text.Length > 0;
            if (_clear.Visible != hasText)
            {
                _clear.Visible = hasText;
                LayoutControls();
            }
            InputTextChanged?.Invoke(this, EventArgs.Empty);
        };
        _input.KeyDown += (_, e) =>
        {
            if (e.KeyCode == Keys.Enter)
            {
                e.SuppressKeyPress = true;
                SearchRequested?.Invoke(this, EventArgs.Empty);
            }
            else if (e.KeyCode == Keys.Escape && _input.Text.Length > 0)
            {
                _input.Text = "";
                e.SuppressKeyPress = true;
            }
        };
        _input.Enter += (_, _) => { _focused = true; Invalidate(); };
        _input.Leave += (_, _) => { _focused = false; Invalidate(); };
        _clear.Click += (_, _) =>
        {
            _input.Text = "";
            _input.Focus();
        };
        _glyph.Click += (_, _) => _input.Focus();
        Click += (_, _) => _input.Focus();
    }

    public override string Text
    {
        get => _input.Text;
        set => _input.Text = value ?? "";
    }

    public void SetInputTabIndex(int index) => _input.TabIndex = index;

    public void FocusInput()
    {
        _input.Focus();
        _input.SelectAll();
    }

    protected override void OnLayout(LayoutEventArgs e)
    {
        base.OnLayout(e);
        LayoutControls();
    }

    private void LayoutControls()
    {
        if (_input == null || _glyph == null || _clear == null) return;
        const int glyphSize = 14;
        _glyph.SetBounds(10, (Height - glyphSize) / 2, glyphSize, glyphSize);
        var clearW = _clear.Visible ? 24 : 0;
        var inputH = _input.PreferredHeight;
        _input.SetBounds(30, (Height - inputH) / 2, Math.Max(20, Width - 30 - 10 - clearW), inputH);
        _clear.SetBounds(Width - 27, (Height - 22) / 2, 22, 22);
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        var g = e.Graphics;
        g.SmoothingMode = SmoothingMode.AntiAlias;
        using (var bg = new SolidBrush(Parent?.BackColor ?? Theme.Background)) g.FillRectangle(bg, ClientRectangle);
        var rect = new RectangleF(0.5f, 0.5f, Math.Max(1f, Width - 1f), Math.Max(1f, Height - 1f));
        var border = _focused ? Theme.Primary : Theme.Border;
        Theme.DrawRounded(g, rect, 8f, Theme.Surface, border, _focused ? 1.5f : 1f);
        base.OnPaint(e);
    }
}

internal sealed class SegmentedControl : Control
{
    private string[] _items = Array.Empty<string>();
    private int _selectedIndex;
    private int _hoverIndex = -1;

    public event EventHandler? SelectedIndexChanged;

    public SegmentedControl()
    {
        SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer |
                 ControlStyles.ResizeRedraw | ControlStyles.Selectable, true);
        Height = 34;
        Cursor = Cursors.Hand;
        Font = Theme.BaseFont;
        TabStop = true;
        BackColor = Theme.Background;
        AccessibleRole = AccessibleRole.Grouping;
    }

    public string[] Items
    {
        get => _items;
        set
        {
            _items = value ?? Array.Empty<string>();
            if (_items.Length == 0) _selectedIndex = 0;
            else if (_selectedIndex >= _items.Length) _selectedIndex = _items.Length - 1;
            Invalidate();
        }
    }

    public int SelectedIndex
    {
        get => _selectedIndex;
        set
        {
            var next = _items.Length == 0 ? 0 : Math.Max(0, Math.Min(_items.Length - 1, value));
            if (_selectedIndex == next) return;
            _selectedIndex = next;
            Invalidate();
            SelectedIndexChanged?.Invoke(this, EventArgs.Empty);
        }
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        var g = e.Graphics;
        g.SmoothingMode = SmoothingMode.AntiAlias;
        var rect = new RectangleF(0.5f, 0.5f, Math.Max(1f, Width - 1f), Math.Max(1f, Height - 1f));
        Theme.DrawRounded(g, rect, 9f, Theme.SurfaceAlt, Theme.Border, 1f);
        if (_items.Length == 0)
        {
            base.OnPaint(e);
            return;
        }
        var inner = new RectangleF(3f, 3f, Math.Max(1f, Width - 6f), Math.Max(1f, Height - 6f));
        var segW = inner.Width / _items.Length;
        for (var i = 0; i < _items.Length; i++)
        {
            var seg = new RectangleF(inner.X + i * segW, inner.Y, segW, inner.Height);
            if (i == _selectedIndex)
            {
                Theme.DrawRounded(g, seg, 7f, Theme.Surface, Theme.Border, 1f);
            }
            else if (i == _hoverIndex)
            {
                Theme.FillRounded(g, seg, 7f, Theme.SurfaceHover);
            }
            var color = i == _selectedIndex ? Theme.Primary : Theme.Muted;
            var font = i == _selectedIndex ? Theme.BaseBoldFont : Theme.BaseFont;
            TextRenderer.DrawText(g, _items[i], font, Rectangle.Round(seg), color,
                TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.SingleLine);
        }
        if (Focused)
        {
            using var pen = new Pen(Theme.Primary, 1.5f) { DashStyle = DashStyle.Dot };
            using var path = Theme.RoundedRect(new RectangleF(2f, 2f, Math.Max(1f, Width - 4f), Math.Max(1f, Height - 4f)), 8f);
            g.DrawPath(pen, path);
        }
        base.OnPaint(e);
    }

    private int IndexAt(Point point)
    {
        if (_items.Length == 0 || Width <= 6) return -1;
        var segW = (Width - 6f) / _items.Length;
        if (segW <= 0) return -1;
        var index = (int)((point.X - 3f) / segW);
        return Math.Max(0, Math.Min(_items.Length - 1, index));
    }

    protected override void OnMouseDown(MouseEventArgs e)
    {
        base.OnMouseDown(e);
        if (e.Button != MouseButtons.Left) return;
        Focus();
        var index = IndexAt(e.Location);
        if (index >= 0) SelectedIndex = index;
    }

    protected override void OnMouseMove(MouseEventArgs e)
    {
        base.OnMouseMove(e);
        var index = IndexAt(e.Location);
        if (index != _hoverIndex)
        {
            _hoverIndex = index;
            Invalidate();
        }
    }

    protected override void OnMouseLeave(EventArgs e)
    {
        base.OnMouseLeave(e);
        if (_hoverIndex != -1)
        {
            _hoverIndex = -1;
            Invalidate();
        }
    }

    protected override bool IsInputKey(Keys keyData)
    {
        if (keyData is Keys.Left or Keys.Right or Keys.Home or Keys.End) return true;
        return base.IsInputKey(keyData);
    }

    protected override void OnKeyDown(KeyEventArgs e)
    {
        base.OnKeyDown(e);
        if (_items.Length == 0) return;
        if (e.KeyCode == Keys.Left) { SelectedIndex = _selectedIndex - 1; e.Handled = true; }
        else if (e.KeyCode == Keys.Right) { SelectedIndex = _selectedIndex + 1; e.Handled = true; }
        else if (e.KeyCode == Keys.Home) { SelectedIndex = 0; e.Handled = true; }
        else if (e.KeyCode == Keys.End) { SelectedIndex = _items.Length - 1; e.Handled = true; }
    }
}

internal sealed class NavItem : Control
{
    private bool _active;
    private bool _hover;

    public string Glyph { get; set; }

    public bool Active
    {
        get => _active;
        set
        {
            if (_active == value) return;
            _active = value;
            Invalidate();
        }
    }

    public void PerformClick()
    {
        OnClick(EventArgs.Empty);
    }

    public NavItem(string text, string glyph)
    {
        SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer |
                 ControlStyles.ResizeRedraw | ControlStyles.Selectable | ControlStyles.SupportsTransparentBackColor, true);
        Text = text;
        Glyph = glyph;
        Height = 42;
        Cursor = Cursors.Hand;
        TabStop = true;
        Font = new Font(Theme.UiFontFamily, 10f);
        AccessibleName = text;
        AccessibleDescription = text;
        BackColor = Theme.PrimaryDark;
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        var g = e.Graphics;
        g.SmoothingMode = SmoothingMode.AntiAlias;
        using (var bg = new SolidBrush(Theme.PrimaryDark)) g.FillRectangle(bg, ClientRectangle);
        var row = new RectangleF(8f, 2f, Math.Max(1f, Width - 16f), Math.Max(1f, Height - 4f));
        if (_active)
        {
            Theme.FillRounded(g, row, 9f, Theme.Primary);
        }
        else if (_hover)
        {
            Theme.FillRounded(g, row, 9f, Color.FromArgb(0x2A, 0x4F, 0x3C));
        }
        var foreground = _active ? Color.White : Theme.OnSidebar;
        using var glyphFont = new Font("Segoe MDL2 Assets", 11f);
        using (var glyphBrush = new SolidBrush(foreground))
        {
            var sf = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center };
            g.DrawString(Glyph, glyphFont, glyphBrush, new RectangleF(16f, 0f, 22f, Height), sf);
        }
        var textRect = new Rectangle(44, 0, Math.Max(10, Width - 52), Height);
        TextRenderer.DrawText(g, Text, Font, textRect, foreground,
            TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.SingleLine);
        if (Focused)
        {
            using var pen = new Pen(Color.FromArgb(0xBF, 0xDD, 0xCB), 1f) { DashStyle = DashStyle.Dot };
            using var path = Theme.RoundedRect(row, 9f);
            g.DrawPath(pen, path);
        }
        base.OnPaint(e);
    }

    protected override void OnMouseEnter(EventArgs e)
    {
        base.OnMouseEnter(e);
        _hover = true;
        Invalidate();
    }

    protected override void OnMouseLeave(EventArgs e)
    {
        base.OnMouseLeave(e);
        _hover = false;
        Invalidate();
    }

    protected override void OnGotFocus(EventArgs e) { base.OnGotFocus(e); Invalidate(); }
    protected override void OnLostFocus(EventArgs e) { base.OnLostFocus(e); Invalidate(); }

    protected override void OnKeyDown(KeyEventArgs e)
    {
        base.OnKeyDown(e);
        if (e.KeyCode is Keys.Enter or Keys.Space)
        {
            e.Handled = true;
            OnClick(EventArgs.Empty);
        }
    }
}

internal sealed class RowPaintEventArgs : EventArgs
{
    public Graphics Graphics { get; }
    public Rectangle Bounds { get; }
    public ListViewItem Item { get; }
    public bool Selected { get; }
    public bool Hot { get; }

    public RowPaintEventArgs(Graphics graphics, Rectangle bounds, ListViewItem item, bool selected, bool hot)
    {
        Graphics = graphics;
        Bounds = bounds;
        Item = item;
        Selected = selected;
        Hot = hot;
    }
}

internal sealed class ThemedListView : ListView
{
    private readonly ImageList _rowHeightImages;
    private int _rowHeight = 60;
    private int _hotIndex = -1;

    public event Action<RowPaintEventArgs>? PaintRow;

    public ThemedListView()
    {
        View = View.Details;
        FullRowSelect = true;
        HideSelection = false;
        MultiSelect = false;
        GridLines = false;
        BorderStyle = BorderStyle.None;
        HeaderStyle = ColumnHeaderStyle.None;
        OwnerDraw = true;
        BackColor = Theme.Surface;
        ForeColor = Theme.Text;
        Font = Theme.BaseFont;
        Columns.Add("");
        TabStop = true;
        DoubleBuffered = true;
        SetStyle(ControlStyles.OptimizedDoubleBuffer | ControlStyles.AllPaintingInWmPaint, true);
        _rowHeightImages = new ImageList { ImageSize = new Size(1, _rowHeight), ColorDepth = ColorDepth.Depth32Bit };
        _rowHeightImages.Images.Add(CreateSizingBitmap(_rowHeight));
        SmallImageList = _rowHeightImages;
        Resize += (_, _) => UpdateColumnWidth();
        HandleCreated += (_, _) => UpdateColumnWidth();
        MouseMove += (_, e) => UpdateHot(e.X, e.Y);
        MouseLeave += (_, _) => SetHot(-1);
    }

    public int RowHeight
    {
        get => _rowHeight;
        set
        {
            value = Math.Max(28, value);
            if (value == _rowHeight) return;
            _rowHeight = value;
            _rowHeightImages.Images.Clear();
            _rowHeightImages.ImageSize = new Size(1, _rowHeight);
            _rowHeightImages.Images.Add(CreateSizingBitmap(_rowHeight));
            Invalidate();
        }
    }

    public void UpdateColumnWidth()
    {
        if (Columns.Count == 0) return;
        Columns[0].Width = Math.Max(10, ClientSize.Width - 1);
    }

    private static Bitmap CreateSizingBitmap(int height)
    {
        var bitmap = new Bitmap(1, Math.Max(1, height));
        using var g = Graphics.FromImage(bitmap);
        g.Clear(Color.Transparent);
        return bitmap;
    }

    private void UpdateHot(int x, int y)
    {
        var hit = HitTest(x, y);
        var index = -1;
        if (hit.Item != null)
        {
            var bounds = hit.Item.Bounds;
            if (bounds.Height <= 0 || (y >= bounds.Top && y <= bounds.Bottom)) index = hit.Item.Index;
        }
        SetHot(index);
    }

    private void SetHot(int index)
    {
        if (_hotIndex == index) return;
        var previous = _hotIndex;
        _hotIndex = index;
        InvalidateRow(previous);
        InvalidateRow(index);
    }

    private void InvalidateRow(int index)
    {
        if (index < 0 || index >= Items.Count) return;
        var bounds = Items[index].Bounds;
        if (bounds.Height <= 0) return;
        Invalidate(new Rectangle(0, Math.Max(0, bounds.Top - 1), Math.Max(1, ClientSize.Width), bounds.Height + 2));
    }

    protected override void OnDrawItem(DrawListViewItemEventArgs e)
    {
        if (View == View.Details)
        {
            // 详情视图由 OnDrawSubItem 逐列绘制；这里不调用默认绘制。
            return;
        }
        DrawRow(e.Graphics, e.Bounds, e.Item, (e.State & ListViewItemStates.Selected) != 0);
    }

    protected override void OnDrawSubItem(DrawListViewSubItemEventArgs e)
    {
        if (e.ColumnIndex != 0) return;
        var selected = (e.ItemState & ListViewItemStates.Selected) != 0;
        DrawRow(e.Graphics, e.Bounds, e.Item, selected);
    }

    private void DrawRow(Graphics g, Rectangle bounds, ListViewItem item, bool selected)
    {
        g.SmoothingMode = SmoothingMode.AntiAlias;
        using (var background = new SolidBrush(Theme.Surface))
        {
            g.FillRectangle(background, 0, bounds.Y, Math.Max(bounds.Right, ClientSize.Width), bounds.Height);
        }
        var hot = item.Index == _hotIndex;
        var row = new Rectangle(8, bounds.Y + 3, Math.Max(20, bounds.Width - 16), Math.Max(10, bounds.Height - 6));
        if (selected)
        {
            Theme.FillRounded(g, row, 9f, Theme.PrimarySoft);
            var bar = new RectangleF(row.X + 3f, row.Y + Math.Min(12f, row.Height / 4f), 3f,
                Math.Max(6f, row.Height - Math.Min(24f, row.Height / 2f)));
            Theme.FillRounded(g, bar, 1.5f, Theme.Primary);
        }
        else if (hot)
        {
            Theme.FillRounded(g, row, 9f, Theme.SurfaceHover);
        }
        if (selected && Focused)
        {
            using var pen = new Pen(Theme.Primary, 1f);
            using var path = Theme.RoundedRect(row, 9f);
            g.DrawPath(pen, path);
        }
        PaintRow?.Invoke(new RowPaintEventArgs(g, row, item, selected, hot && !selected));
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            SmallImageList = null;
            _rowHeightImages.Dispose();
        }
        base.Dispose(disposing);
    }
}

internal sealed class LoadingBar : Control
{
    private readonly System.Windows.Forms.Timer _timer;
    private int _offset;

    public LoadingBar()
    {
        SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
        Height = 6;
        BackColor = Theme.Surface;
        _timer = new System.Windows.Forms.Timer { Interval = 28 };
        _timer.Tick += (_, _) =>
        {
            _offset = (_offset + 4) % 180;
            Invalidate();
        };
    }

    public void StartAnimation()
    {
        _timer.Stop();
        _timer.Start();
    }

    public void StopAnimation()
    {
        _timer.Stop();
    }

    protected override void OnVisibleChanged(EventArgs e)
    {
        base.OnVisibleChanged(e);
        if (Visible && !DesignMode) _timer.Start();
        else _timer.Stop();
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        var g = e.Graphics;
        g.SmoothingMode = SmoothingMode.AntiAlias;
        var track = new RectangleF(0.5f, 0.5f, Math.Max(1f, Width - 1f), Math.Max(1f, Height - 1f));
        Theme.FillRounded(g, track, Height / 2f, Theme.SurfaceAlt);
        var thumbW = Math.Max(24f, Width * 0.36f);
        var span = Math.Max(1f, Width - thumbW + 24f);
        var x = (_offset / 180f) * span - 12f;
        var thumb = new RectangleF(x, 0f, thumbW, Height);
        using var clip = Theme.RoundedRect(new RectangleF(0, 0, Width, Height), Height / 2f);
        var state = g.Save();
        g.SetClip(clip);
        Theme.FillRounded(g, thumb, Height / 2f, Theme.Primary);
        g.Restore(state);
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing) _timer.Dispose();
        base.Dispose(disposing);
    }
}

internal sealed class StateOverlay : UserControl
{
    private readonly Label _glyph;
    private readonly Label _title;
    private readonly Label _subtitle;
    private readonly Button _action;
    private readonly LoadingBar _loadingBar;
    private bool _loadingMode;

    public event EventHandler? ActionClicked;

    public StateOverlay()
    {
        SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
        BackColor = Theme.Surface;
        Dock = DockStyle.Fill;
        Visible = false;

        _glyph = new Label
        {
            Text = "",
            Font = Theme.GlyphLargeFont,
            ForeColor = Theme.Subtle,
            BackColor = Color.Transparent,
            AutoSize = false,
            TextAlign = ContentAlignment.MiddleCenter,
        };
        _title = new Label
        {
            Text = "",
            Font = Theme.SectionFont,
            ForeColor = Theme.Text,
            BackColor = Color.Transparent,
            AutoSize = false,
            TextAlign = ContentAlignment.MiddleCenter,
        };
        _subtitle = new Label
        {
            Text = "",
            Font = Theme.BaseFont,
            ForeColor = Theme.Muted,
            BackColor = Color.Transparent,
            AutoSize = false,
            TextAlign = ContentAlignment.MiddleCenter,
        };
        _action = Theme.CreateButton("重试", ButtonKind.Secondary);
        _action.AutoSize = true;
        _action.Visible = false;
        _action.Click += (_, _) => ActionClicked?.Invoke(this, EventArgs.Empty);
        _loadingBar = new LoadingBar { Visible = false };

        Controls.AddRange(new Control[] { _glyph, _title, _subtitle, _action, _loadingBar });
    }

    public void ShowLoading(string message = "正在加载…")
    {
        _loadingMode = true;
        _glyph.Visible = false;
        _loadingBar.Visible = true;
        _title.Text = message;
        _title.Font = Theme.BaseFont;
        _title.ForeColor = Theme.Muted;
        _subtitle.Visible = false;
        _action.Visible = false;
        Visible = true;
        BringToFront();
        _loadingBar.StartAnimation();
        LayoutContent();
    }

    public void ShowEmpty(string glyph, string title, string subtitle, string? actionText = null)
    {
        _loadingMode = false;
        _glyph.Text = glyph;
        _glyph.ForeColor = Theme.Primary;
        _glyph.Visible = true;
        _title.Text = title;
        _title.Font = Theme.SectionFont;
        _title.ForeColor = Theme.Text;
        _subtitle.Text = subtitle;
        _subtitle.Visible = !string.IsNullOrWhiteSpace(subtitle);
        _loadingBar.StopAnimation();
        _loadingBar.Visible = false;
        _action.Text = actionText ?? "";
        _action.Visible = !string.IsNullOrWhiteSpace(actionText);
        _action.BackColor = Theme.Background;
        Theme.StyleButton(_action, ButtonKind.Primary);
        Visible = true;
        BringToFront();
        LayoutContent();
    }

    public void ShowError(string message, string retryText = "重试")
    {
        _loadingMode = false;
        _glyph.Text = Icons.Warning;
        _glyph.ForeColor = Theme.Gold;
        _glyph.Visible = true;
        _title.Text = "加载失败";
        _title.Font = Theme.SectionFont;
        _title.ForeColor = Theme.Text;
        _subtitle.Text = string.IsNullOrWhiteSpace(message) ? "请稍后重试" : message;
        _subtitle.Visible = true;
        _loadingBar.StopAnimation();
        _loadingBar.Visible = false;
        _action.Text = retryText;
        _action.Visible = true;
        _action.BackColor = Theme.Surface;
        Theme.StyleButton(_action, ButtonKind.Secondary);
        Visible = true;
        BringToFront();
        LayoutContent();
    }

    public void HideState()
    {
        Visible = false;
        _loadingBar.StopAnimation();
        _loadingBar.Visible = false;
    }

    protected override void OnLayout(LayoutEventArgs e)
    {
        base.OnLayout(e);
        LayoutContent();
    }

    private void LayoutContent()
    {
        if (_title == null || _subtitle == null || _action == null || _glyph == null || _loadingBar == null) return;
        var center = Width / 2;
        if (_loadingMode)
        {
            var barW = Math.Min(180, Math.Max(80, Width - 80));
            _title.SetBounds(0, Height / 2 - 26, Width, 24);
            _loadingBar.SetBounds((Width - barW) / 2, Height / 2 + 6, barW, 6);
            return;
        }
        var glyphH = _glyph.Visible ? 48 : 0;
        var titleH = 28;
        var subtitleH = _subtitle.Visible ? Math.Min(64, TextHeight(_subtitle.Text, Math.Max(80, Math.Min(460, Width - 60)), _subtitle.Font) + 6) : 0;
        var actionH = _action.Visible ? 40 : 0;
        var total = glyphH + titleH + subtitleH + (actionH > 0 ? 8 + actionH : 0) + (_subtitle.Visible ? 2 : 0);
        var y = Math.Max(12, (Height - total) / 2);
        _glyph.SetBounds(0, y, Width, glyphH - 4);
        y += glyphH;
        _title.SetBounds(16, y, Math.Max(10, Width - 32), titleH);
        y += titleH + 2;
        if (_subtitle.Visible)
        {
            var subW = Math.Min(460, Math.Max(80, Width - 60));
            _subtitle.SetBounds(center - subW / 2, y, subW, Math.Max(20, subtitleH));
            y += subtitleH;
        }
        if (_action.Visible)
        {
            var actionW = Math.Max(92, _action.PreferredSize.Width);
            _action.AutoSize = false;
            _action.SetBounds(center - actionW / 2, y + 10, actionW, 36);
        }
    }

    private int TextHeight(string text, int width, Font font)
    {
        if (string.IsNullOrEmpty(text)) return 0;
        var measured = TextRenderer.MeasureText(text, font, new Size(width, 400), TextFormatFlags.WordBreak | TextFormatFlags.TextBoxControl);
        return Math.Max(20, measured.Height);
    }

    protected override void OnResize(EventArgs e)
    {
        base.OnResize(e);
        LayoutContent();
    }
}
