using System.Drawing;
using System.Windows.Forms;

namespace JtWorkbench.App;

internal static class Theme
{
    public static readonly Color Primary = Color.FromArgb(0x2F, 0x6B, 0x4F);
    public static readonly Color PrimaryDark = Color.FromArgb(0x1F, 0x3D, 0x2E);
    public static readonly Color Background = Color.FromArgb(0xF7, 0xF5, 0xEF);
    public static readonly Color Surface = Color.FromArgb(0xFF, 0xFD, 0xF8);
    public static readonly Color Text = Color.FromArgb(0x1E, 0x24, 0x20);
    public static readonly Color Muted = Color.FromArgb(0x5C, 0x6B, 0x5F);
    public static readonly Color Border = Color.FromArgb(0xD8, 0xD5, 0xCB);
    public static readonly Font BaseFont = new("Microsoft YaHei UI", 9.5f);
    public static readonly Font TitleFont = new("Microsoft YaHei UI", 14f, FontStyle.Bold);
    public static readonly Font EditorFont = new("Microsoft YaHei UI", 11f);

    public static void ApplyForm(Form form)
    {
        form.BackColor = Background;
        form.ForeColor = Text;
        form.Font = BaseFont;
        form.AutoScaleMode = AutoScaleMode.Dpi;
    }

    public static Button CreateButton(string text, bool primary = false)
    {
        var button = new Button
        {
            Text = text,
            AutoSize = true,
            MinimumSize = new Size(78, 32),
            FlatStyle = FlatStyle.Flat,
            BackColor = primary ? Primary : Surface,
            ForeColor = primary ? Color.White : Text,
            Font = BaseFont,
            Cursor = Cursors.Hand,
            Padding = new Padding(8, 2, 8, 2),
            UseVisualStyleBackColor = false,
        };
        button.FlatAppearance.BorderColor = primary ? Primary : Border;
        button.FlatAppearance.BorderSize = 1;
        return button;
    }

    public static TextBox CreateTextBox(string? placeholder = null)
    {
        return new TextBox
        {
            Font = BaseFont,
            BorderStyle = BorderStyle.FixedSingle,
            BackColor = Surface,
            ForeColor = Text,
        };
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
}
