using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Runtime.InteropServices;
using System.Windows.Forms;

namespace JtWorkbench.App;

internal enum ButtonKind
{
    Secondary,
    Primary,
    Ghost,
    Danger,
    DangerGhost,
    SidebarGhost,
}

internal static class Theme
{
    // ---- 调色板（与 Android 端 / Web 端保持一致的纸色 + 森林绿）----
    public static readonly Color Primary = Color.FromArgb(0x2F, 0x6B, 0x4F);
    public static readonly Color PrimaryDark = Color.FromArgb(0x1F, 0x3D, 0x2E);
    public static readonly Color PrimaryHover = Color.FromArgb(0x3A, 0x7F, 0x5F);
    public static readonly Color PrimaryPressed = Color.FromArgb(0x27, 0x59, 0x42);
    public static readonly Color PrimarySoft = Color.FromArgb(0xE3, 0xEF, 0xE7);
    public static readonly Color OnSidebar = Color.FromArgb(0xD5, 0xE8, 0xDB);

    public static readonly Color Background = Color.FromArgb(0xF7, 0xF5, 0xEF);
    public static readonly Color Surface = Color.FromArgb(0xFF, 0xFD, 0xF8);
    public static readonly Color SurfaceHover = Color.FromArgb(0xF3, 0xF1, 0xEA);
    public static readonly Color SurfaceAlt = Color.FromArgb(0xEE, 0xEC, 0xE4);

    public static readonly Color Text = Color.FromArgb(0x1E, 0x24, 0x20);
    public static readonly Color Muted = Color.FromArgb(0x5C, 0x6B, 0x5F);
    public static readonly Color Subtle = Color.FromArgb(0x7B, 0x84, 0x7D);
    public static readonly Color Border = Color.FromArgb(0xD8, 0xD5, 0xCB);
    public static readonly Color BorderStrong = Color.FromArgb(0xBF, 0xBC, 0xB1);

    public static readonly Color Danger = Color.FromArgb(0xB3, 0x26, 0x1E);
    public static readonly Color DangerHover = Color.FromArgb(0x9A, 0x1F, 0x18);
    public static readonly Color DangerSoft = Color.FromArgb(0xF7, 0xE4, 0xE2);
    public static readonly Color Gold = Color.FromArgb(0xC9, 0x8A, 0x1E);
    public static readonly Color GoldSoft = Color.FromArgb(0xFB, 0xF0, 0xD9);
    public static readonly Color Success = Color.FromArgb(0x2F, 0x6B, 0x4F);
    public static readonly Color InfoSoft = Color.FromArgb(0xEA, 0xF1, 0xEC);

    // ---- 字体 ----
    public const string UiFontFamily = "Microsoft YaHei UI";
    public static readonly Font BaseFont = new(UiFontFamily, 9.5f);
    public static readonly Font BaseBoldFont = new(UiFontFamily, 9.5f, FontStyle.Bold);
    public static readonly Font SmallFont = new(UiFontFamily, 8.5f);
    public static readonly Font SectionFont = new(UiFontFamily, 10.5f, FontStyle.Bold);
    public static readonly Font TitleFont = new(UiFontFamily, 14f, FontStyle.Bold);
    public static readonly Font PageTitleFont = new(UiFontFamily, 15f, FontStyle.Bold);
    public static readonly Font EditorFont = new(UiFontFamily, 11f);
    public static readonly Font MonoFont = new("Consolas", 10.5f);
    public static readonly Font GlyphFont = new("Segoe MDL2 Assets", 10.5f);
    public static readonly Font GlyphLargeFont = new("Segoe MDL2 Assets", 24f);
    public static readonly Font BrandFont = new(UiFontFamily, 15f, FontStyle.Bold);

    internal static readonly ToolTip Tips = new()
    {
        InitialDelay = 400,
        ReshowDelay = 100,
        AutoPopDelay = 6000,
        ShowAlways = true,
    };

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, string lParam);

    public static void ApplyForm(Form form)
    {
        form.BackColor = Background;
        form.ForeColor = Text;
        form.Font = BaseFont;
        form.AutoScaleMode = AutoScaleMode.Dpi;
        try
        {
            var icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            if (icon != null) form.Icon = icon;
        }
        catch
        {
            /* 无法提取图标时使用系统默认图标 */
        }
    }

    public static void StyleDialog(Form form, string title, Size clientSize, bool resizable = false)
    {
        ApplyForm(form);
        form.Text = title;
        form.StartPosition = FormStartPosition.CenterParent;
        form.FormBorderStyle = resizable ? FormBorderStyle.Sizable : FormBorderStyle.FixedDialog;
        form.MaximizeBox = resizable;
        form.MinimizeBox = false;
        form.ShowInTaskbar = false;
        form.ClientSize = clientSize;
    }

    // ---- 按钮 ----

    public static Button CreateButton(string text, bool primary = false) =>
        CreateButton(text, primary ? ButtonKind.Primary : ButtonKind.Secondary);

    public static Button CreateButton(string text, ButtonKind kind)
    {
        var button = new Button
        {
            Text = text,
            AutoSize = true,
            AutoSizeMode = AutoSizeMode.GrowAndShrink,
            MinimumSize = new Size(72, 34),
            FlatStyle = FlatStyle.Flat,
            Font = BaseFont,
            Cursor = Cursors.Hand,
            Padding = new Padding(10, 3, 10, 3),
            UseVisualStyleBackColor = false,
            TabStop = true,
        };
        StyleButton(button, kind);
        return button;
    }

    public static Button CreateBlockButton(string text, ButtonKind kind)
    {
        var button = CreateButton(text, kind);
        button.AutoSize = false;
        button.AutoSizeMode = AutoSizeMode.GrowOnly;
        button.MinimumSize = Size.Empty;
        button.Size = new Size(200, 40);
        return button;
    }

    public static Button CreateIconButton(string glyph, string accessibleName, string tooltip, ButtonKind kind = ButtonKind.Ghost)
    {
        var button = new Button
        {
            Text = glyph,
            Font = GlyphFont,
            AutoSize = false,
            Size = new Size(36, 34),
            MinimumSize = new Size(36, 34),
            FlatStyle = FlatStyle.Flat,
            Cursor = Cursors.Hand,
            Padding = new Padding(0),
            UseVisualStyleBackColor = false,
            TabStop = true,
            AccessibleName = accessibleName,
        };
        StyleButton(button, kind);
        if (!string.IsNullOrEmpty(tooltip)) Tips.SetToolTip(button, tooltip);
        return button;
    }

    public static void StyleButton(Button button, ButtonKind kind)
    {
        switch (kind)
        {
            case ButtonKind.Primary:
                button.BackColor = Primary;
                button.ForeColor = Color.White;
                button.FlatAppearance.BorderColor = Primary;
                button.FlatAppearance.BorderSize = 1;
                button.FlatAppearance.MouseOverBackColor = PrimaryHover;
                button.FlatAppearance.MouseDownBackColor = PrimaryPressed;
                break;
            case ButtonKind.Ghost:
                button.BackColor = Background;
                button.ForeColor = Muted;
                button.FlatAppearance.BorderColor = Background;
                button.FlatAppearance.BorderSize = 0;
                button.FlatAppearance.MouseOverBackColor = SurfaceHover;
                button.FlatAppearance.MouseDownBackColor = SurfaceAlt;
                break;
            case ButtonKind.Danger:
                button.BackColor = Danger;
                button.ForeColor = Color.White;
                button.FlatAppearance.BorderColor = Danger;
                button.FlatAppearance.BorderSize = 1;
                button.FlatAppearance.MouseOverBackColor = DangerHover;
                button.FlatAppearance.MouseDownBackColor = Danger;
                break;
            case ButtonKind.DangerGhost:
                button.BackColor = Background;
                button.ForeColor = Danger;
                button.FlatAppearance.BorderColor = Background;
                button.FlatAppearance.BorderSize = 0;
                button.FlatAppearance.MouseOverBackColor = DangerSoft;
                button.FlatAppearance.MouseDownBackColor = DangerSoft;
                break;
            case ButtonKind.SidebarGhost:
                button.BackColor = PrimaryDark;
                button.ForeColor = OnSidebar;
                button.FlatAppearance.BorderColor = PrimaryDark;
                button.FlatAppearance.BorderSize = 0;
                button.FlatAppearance.MouseOverBackColor = Color.FromArgb(0x2A, 0x4F, 0x3C);
                button.FlatAppearance.MouseDownBackColor = Primary;
                break;
            default:
                button.BackColor = Surface;
                button.ForeColor = Text;
                button.FlatAppearance.BorderColor = Border;
                button.FlatAppearance.BorderSize = 1;
                button.FlatAppearance.MouseOverBackColor = SurfaceHover;
                button.FlatAppearance.MouseDownBackColor = SurfaceAlt;
                break;
        }
    }

    // ---- 输入控件 ----

    public static TextBox CreateTextBox(string? placeholder = null)
    {
        var box = new TextBox
        {
            Font = BaseFont,
            BorderStyle = BorderStyle.FixedSingle,
            BackColor = Surface,
            ForeColor = Text,
            Margin = new Padding(0),
        };
        if (!string.IsNullOrEmpty(placeholder))
        {
            SetPlaceholder(box, placeholder!);
        }
        return box;
    }

    public static void SetPlaceholder(TextBox box, string placeholder)
    {
        if (box.Multiline || string.IsNullOrEmpty(placeholder)) return;
        void Apply()
        {
            if (box.IsHandleCreated)
            {
                SendMessage(box.Handle, 0x1501, (IntPtr)1, placeholder);
            }
        }
        if (box.IsHandleCreated) Apply();
        else box.HandleCreated += (_, _) => Apply();
    }

    public static ComboBox CreateComboBox()
    {
        return new ComboBox
        {
            DropDownStyle = ComboBoxStyle.DropDownList,
            FlatStyle = FlatStyle.Flat,
            Font = BaseFont,
            BackColor = Surface,
            ForeColor = Text,
            IntegralHeight = false,
            DropDownHeight = 260,
            Margin = new Padding(0),
        };
    }

    public static CheckBox CreateCheckBox(string text)
    {
        return new CheckBox
        {
            Text = text,
            AutoSize = true,
            Font = BaseFont,
            ForeColor = Text,
            BackColor = Background,
            Cursor = Cursors.Hand,
            Margin = new Padding(0),
        };
    }

    public static Label CreateLabel(string text, Font? font = null, Color? color = null)
    {
        return new Label
        {
            Text = text,
            AutoSize = true,
            Font = font ?? BaseFont,
            ForeColor = color ?? Text,
            BackColor = Color.Transparent,
            Margin = new Padding(0),
        };
    }

    private static readonly System.Collections.Generic.Dictionary<string, Bitmap> GlyphMenuImages = new();

    public static ContextMenuStrip CreateContextMenu()
    {
        return new ContextMenuStrip
        {
            Renderer = new ToolStripProfessionalRenderer(new ThemeColorTable()),
            BackColor = Surface,
            ForeColor = Text,
            Font = BaseFont,
            ShowImageMargin = true,
            ImageScalingSize = new Size(16, 16),
            Padding = new Padding(4),
        };
    }

    private static Bitmap GlyphMenuImage(string glyph)
    {
        if (GlyphMenuImages.TryGetValue(glyph, out var cached)) return cached;
        var bitmap = new Bitmap(16, 16);
        using (var g = Graphics.FromImage(bitmap))
        {
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.Clear(Color.Transparent);
            using var font = new Font("Segoe MDL2 Assets", 10f);
            using var brush = new SolidBrush(Theme.Muted);
            using var format = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center };
            g.DrawString(glyph, font, brush, new RectangleF(0, 0, 16, 16), format);
        }
        GlyphMenuImages[glyph] = bitmap;
        return bitmap;
    }

    public static ToolStripMenuItem CreateMenuItem(string text, string? glyph = null, EventHandler? onClick = null)
    {
        var item = new ToolStripMenuItem(text)
        {
            ForeColor = Text,
            Padding = new Padding(4, 4, 8, 4),
            Font = BaseFont,
            ImageScaling = ToolStripItemImageScaling.None,
        };
        if (!string.IsNullOrEmpty(glyph)) item.Image = GlyphMenuImage(glyph!);
        if (onClick != null) item.Click += onClick;
        return item;
    }

    // ---- 自绘辅助 ----

    public static GraphicsPath RoundedRect(RectangleF rect, float radius)
    {
        var path = new GraphicsPath();
        var d = Math.Max(0.5f, Math.Min(radius * 2, Math.Min(rect.Width, rect.Height)));
        if (d <= 1f)
        {
            path.AddRectangle(rect);
            return path;
        }
        path.AddArc(rect.X, rect.Y, d, d, 180, 90);
        path.AddArc(rect.Right - d, rect.Y, d, d, 270, 90);
        path.AddArc(rect.Right - d, rect.Bottom - d, d, d, 0, 90);
        path.AddArc(rect.X, rect.Bottom - d, d, d, 90, 90);
        path.CloseFigure();
        return path;
    }

    public static void FillRounded(Graphics g, RectangleF rect, float radius, Color color)
    {
        using var path = RoundedRect(rect, radius);
        using var brush = new SolidBrush(color);
        g.FillPath(brush, path);
    }

    public static void DrawRounded(Graphics g, RectangleF rect, float radius, Color fill, Color border, float borderWidth = 1f)
    {
        using var path = RoundedRect(rect, radius);
        using var brush = new SolidBrush(fill);
        g.FillPath(brush, path);
        using var pen = new Pen(border, borderWidth);
        g.DrawPath(pen, path);
    }

    public static ListView CreateListView()
    {
        return new ListView
        {
            View = View.Details,
            FullRowSelect = true,
            HideSelection = false,
            MultiSelect = false,
            GridLines = false,
            BorderStyle = BorderStyle.FixedSingle,
            BackColor = Surface,
            ForeColor = Text,
            Font = BaseFont,
            HeaderStyle = ColumnHeaderStyle.Nonclickable,
            OwnerDraw = false,
        };
    }

    private sealed class ThemeColorTable : ProfessionalColorTable
    {
        public override Color MenuBorder => Border;
        public override Color MenuItemBorder => PrimarySoft;
        public override Color MenuItemSelected => PrimarySoft;
        public override Color MenuItemSelectedGradientBegin => PrimarySoft;
        public override Color MenuItemSelectedGradientEnd => PrimarySoft;
        public override Color MenuItemPressedGradientBegin => SurfaceAlt;
        public override Color MenuItemPressedGradientEnd => SurfaceAlt;
        public override Color ToolStripDropDownBackground => Surface;
        public override Color ImageMarginGradientBegin => Surface;
        public override Color ImageMarginGradientMiddle => Surface;
        public override Color ImageMarginGradientEnd => Surface;
        public override Color SeparatorDark => Border;
        public override Color SeparatorLight => Surface;
    }
}
