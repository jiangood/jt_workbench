import {createTheme} from '@mui/material/styles';

const fontFamily = '"Noto Sans CJK SC", "PingFang SC", "Microsoft YaHei", system-ui, -apple-system, sans-serif';

const sharedPalette = {
    secondary: {
        main: '#4b7f6d',
    },
};

function paletteFor(mode) {
    if (mode === 'dark') {
        return {
            mode: 'dark',
            primary: {
                main: '#49b88e',
                dark: '#3a9d77',
                light: '#73d3ae',
                contrastText: '#04180f',
            },
            ...sharedPalette,
            secondary: {
                main: '#7ab8a3',
                contrastText: '#04180f',
            },
            error: {
                main: '#f08074',
            },
            warning: {
                main: '#e7b25a',
            },
            success: {
                main: '#57c98f',
            },
            info: {
                main: '#7cb3d6',
            },
            background: {
                default: '#0e1411',
                paper: '#151d19',
            },
            text: {
                primary: '#e8f0eb',
                secondary: '#9fb2a7',
                disabled: '#6d8076',
            },
            divider: '#27342d',
            action: {
                hover: 'rgba(232, 240, 235, 0.06)',
                selected: 'rgba(73, 184, 142, 0.16)',
                disabled: 'rgba(232, 240, 235, 0.3)',
                disabledBackground: 'rgba(232, 240, 235, 0.12)',
            },
        };
    }
    return {
        mode: 'light',
        primary: {
            main: '#1f6f54',
            dark: '#195c46',
            light: '#3a8a6e',
            contrastText: '#ffffff',
        },
        ...sharedPalette,
        error: {
            main: '#bf3b2c',
        },
        warning: {
            main: '#b0700a',
        },
        success: {
            main: '#2a8a58',
        },
        info: {
            main: '#3d6d8f',
        },
        background: {
            default: '#f2f5f3',
            paper: '#ffffff',
        },
        text: {
            primary: '#17231d',
            secondary: '#5d6e64',
            disabled: '#93a39a',
        },
        divider: '#dfe6e1',
        action: {
            hover: 'rgba(23, 35, 29, 0.05)',
            selected: 'rgba(31, 111, 84, 0.1)',
            disabled: 'rgba(23, 35, 29, 0.32)',
            disabledBackground: 'rgba(23, 35, 29, 0.1)',
        },
    };
}

/**
 * 生成与 CSS 变量（styles/global.css）保持一致的 MUI 主题。
 * mode: 'light' | 'dark'
 */
export function createAppTheme(mode = 'light') {
    const dark = mode === 'dark';
    const palette = paletteFor(mode);
    return createTheme({
        palette,
        typography: {
            fontFamily,
            fontSize: 14,
            h1: {fontWeight: 700},
            h2: {fontWeight: 700},
            h3: {fontWeight: 700},
            h4: {fontWeight: 700},
            subtitle2: {fontWeight: 600},
            button: {
                textTransform: 'none',
                fontWeight: 600,
                letterSpacing: 0,
            },
        },
        shape: {
            borderRadius: 14,
        },
        shadows: [
            'none',
            dark ? '0 1px 2px rgba(0, 0, 0, 0.35)' : '0 1px 2px rgba(16, 32, 24, 0.06)',
            dark ? '0 2px 6px rgba(0, 0, 0, 0.4)' : '0 2px 6px rgba(16, 32, 24, 0.06)',
            dark ? '0 4px 12px rgba(0, 0, 0, 0.45)' : '0 4px 12px rgba(16, 32, 24, 0.08)',
            dark ? '0 6px 18px rgba(0, 0, 0, 0.5)' : '0 6px 18px rgba(16, 32, 24, 0.1)',
            ...Array.from({length: 20}, () => (dark ? '0 12px 32px rgba(0, 0, 0, 0.55)' : '0 12px 32px rgba(12, 24, 18, 0.12)')),
        ],
        components: {
            MuiCssBaseline: {
                styleOverrides: {
                    body: {
                        fontFamily,
                        backgroundColor: palette.background.default,
                        color: palette.text.primary,
                        WebkitFontSmoothing: 'antialiased',
                        MozOsxFontSmoothing: 'grayscale',
                    },
                },
            },
            MuiPaper: {
                styleOverrides: {
                    rounded: {
                        borderRadius: 16,
                    },
                    root: {
                        backgroundImage: 'none',
                    },
                },
            },
            MuiCard: {
                defaultProps: {
                    elevation: 0,
                },
                styleOverrides: {
                    root: {
                        borderRadius: 16,
                        border: `1px solid ${palette.divider}`,
                        backgroundImage: 'none',
                        boxShadow: dark ? '0 1px 2px rgba(0, 0, 0, 0.35)' : '0 1px 2px rgba(16, 32, 24, 0.05)',
                    },
                },
            },
            MuiAppBar: {
                defaultProps: {
                    elevation: 0,
                    color: 'inherit',
                },
                styleOverrides: {
                    root: {
                        backgroundImage: 'none',
                        boxShadow: 'none',
                    },
                },
            },
            MuiButton: {
                defaultProps: {
                    disableElevation: true,
                },
                styleOverrides: {
                    root: {
                        minHeight: 40,
                        padding: '6px 16px',
                        borderRadius: 11,
                        whiteSpace: 'nowrap',
                        transition: 'background-color 0.16s ease, border-color 0.16s ease, color 0.16s ease, box-shadow 0.16s ease',
                    },
                    sizeSmall: {
                        minHeight: 34,
                        padding: '4px 12px',
                        fontSize: 13,
                    },
                    outlined: {
                        borderColor: palette.divider,
                        '&:hover': {
                            borderColor: palette.mode === 'dark' ? '#3c5147' : '#bfcdc4',
                            backgroundColor: palette.action.hover,
                        },
                    },
                    text: {
                        '&:hover': {
                            backgroundColor: palette.action.hover,
                        },
                    },
                },
            },
            MuiIconButton: {
                styleOverrides: {
                    root: {
                        minWidth: 40,
                        minHeight: 40,
                        borderRadius: 12,
                        transition: 'background-color 0.16s ease, color 0.16s ease',
                    },
                },
            },
            MuiListItemButton: {
                styleOverrides: {
                    root: {
                        minHeight: 44,
                        borderRadius: 12,
                        transition: 'background-color 0.16s ease, color 0.16s ease',
                    },
                },
            },
            MuiListItemIcon: {
                styleOverrides: {
                    root: {
                        color: 'inherit',
                    },
                },
            },
            MuiTextField: {
                defaultProps: {
                    size: 'small',
                },
            },
            MuiFormControl: {
                defaultProps: {
                    size: 'small',
                },
            },
            MuiOutlinedInput: {
                styleOverrides: {
                    root: {
                        borderRadius: 12,
                        backgroundColor: palette.background.paper,
                        transition: 'background-color 0.16s ease, box-shadow 0.16s ease',
                        '&:hover .MuiOutlinedInput-notchedOutline': {
                            borderColor: palette.text.secondary,
                        },
                        '&.Mui-focused': {
                            boxShadow: dark
                                ? '0 0 0 3px rgba(73, 184, 142, 0.16)'
                                : '0 0 0 3px rgba(31, 111, 84, 0.12)',
                        },
                    },
                    notchedOutline: {
                        borderColor: palette.divider,
                    },
                },
            },
            MuiInputLabel: {
                styleOverrides: {
                    root: {
                        color: palette.text.secondary,
                    },
                },
            },
            MuiDialog: {
                styleOverrides: {
                    paper: {
                        borderRadius: 20,
                        backgroundImage: 'none',
                        boxShadow: dark ? '0 24px 60px rgba(0, 0, 0, 0.55)' : '0 24px 60px rgba(12, 24, 18, 0.2)',
                    },
                    root: {
                        '& .MuiBackdrop-root': {
                            backgroundColor: dark ? 'rgba(0, 0, 0, 0.62)' : 'rgba(12, 20, 15, 0.46)',
                        },
                    },
                },
            },
            MuiDialogTitle: {
                styleOverrides: {
                    root: {
                        fontSize: 17,
                        fontWeight: 700,
                        padding: '14px 16px 10px',
                    },
                },
            },
            MuiDialogContent: {
                styleOverrides: {
                    root: {
                        padding: '8px 16px 14px',
                    },
                },
            },
            MuiDialogActions: {
                styleOverrides: {
                    root: {
                        padding: '10px 14px 14px',
                    },
                },
            },
            MuiMenu: {
                styleOverrides: {
                    paper: {
                        borderRadius: 14,
                        border: `1px solid ${palette.divider}`,
                        boxShadow: dark ? '0 12px 32px rgba(0, 0, 0, 0.55)' : '0 12px 32px rgba(12, 24, 18, 0.16)',
                    },
                },
            },
            MuiMenuItem: {
                styleOverrides: {
                    root: {
                        minHeight: 40,
                        borderRadius: 8,
                        margin: '2px 6px',
                        padding: '6px 10px',
                        fontSize: 14,
                    },
                },
            },
            MuiPopover: {
                styleOverrides: {
                    paper: {
                        borderRadius: 14,
                        border: `1px solid ${palette.divider}`,
                    },
                },
            },
            MuiChip: {
                styleOverrides: {
                    root: {
                        borderRadius: 8,
                        fontWeight: 500,
                    },
                },
            },
            MuiTabs: {
                styleOverrides: {
                    indicator: {
                        height: 3,
                        borderTopLeftRadius: 3,
                        borderTopRightRadius: 3,
                    },
                },
            },
            MuiTab: {
                styleOverrides: {
                    root: {
                        minHeight: 44,
                        textTransform: 'none',
                        fontWeight: 600,
                        fontSize: 14,
                    },
                },
            },
            MuiToggleButton: {
                styleOverrides: {
                    root: {
                        textTransform: 'none',
                        fontWeight: 600,
                        color: palette.text.secondary,
                        borderColor: palette.divider,
                        '&.Mui-selected': {
                            color: dark ? '#7adbb5' : '#185a45',
                            backgroundColor: dark ? 'rgba(73, 184, 142, 0.16)' : '#e3f1ea',
                        },
                        '&.Mui-selected:hover': {
                            backgroundColor: dark ? 'rgba(73, 184, 142, 0.22)' : '#d9ebe2',
                        },
                    },
                },
            },
            MuiBottomNavigationAction: {
                styleOverrides: {
                    root: {
                        color: palette.text.secondary,
                        '&.Mui-selected': {
                            color: palette.primary.main,
                        },
                    },
                },
            },
            MuiLinearProgress: {
                styleOverrides: {
                    root: {
                        height: 6,
                        borderRadius: 999,
                        backgroundColor: dark ? 'rgba(232, 240, 235, 0.1)' : '#e3ebe6',
                    },
                    bar: {
                        borderRadius: 999,
                    },
                },
            },
            MuiSwitch: {
                styleOverrides: {
                    root: {
                        padding: 8,
                    },
                },
            },
            MuiAccordion: {
                styleOverrides: {
                    root: {
                        backgroundImage: 'none',
                        boxShadow: 'none',
                        '&::before': {
                            display: 'none',
                        },
                    },
                },
            },
            MuiTooltip: {
                defaultProps: {
                    arrow: true,
                },
                styleOverrides: {
                    tooltip: {
                        fontSize: 12,
                        borderRadius: 8,
                        padding: '6px 10px',
                        backgroundColor: dark ? '#e8f0eb' : '#1c2a23',
                        color: dark ? '#101713' : '#ffffff',
                    },
                    arrow: {
                        color: dark ? '#e8f0eb' : '#1c2a23',
                    },
                },
            },
            MuiSkeleton: {
                styleOverrides: {
                    root: {
                        backgroundColor: dark ? 'rgba(232, 240, 235, 0.08)' : '#e7eeea',
                    },
                },
            },
            MuiLink: {
                styleOverrides: {
                    root: {
                        fontWeight: 500,
                    },
                },
            },
            MuiListSubheader: {
                styleOverrides: {
                    root: {
                        backgroundColor: 'transparent',
                    },
                },
            },
            MuiCheckbox: {
                styleOverrides: {
                    root: {
                        '&.Mui-checked': {
                            color: palette.primary.main,
                        },
                    },
                },
            },
        },
    });
}

const theme = createAppTheme('light');

export default theme;
