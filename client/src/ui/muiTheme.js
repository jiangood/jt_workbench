import {createTheme} from '@mui/material/styles';

const fontFamily = '"Noto Sans CJK SC", "PingFang SC", "Microsoft YaHei", system-ui, -apple-system, sans-serif';

function paletteFor(mode) {
    if (mode === 'dark') {
        return {
            mode: 'dark',
            primary: {
                main: '#4fbe93',
                dark: '#3da87d',
                light: '#7dd8b4',
                contrastText: '#062016',
            },
            secondary: {main: '#7ab8a3', contrastText: '#062016'},
            error: {main: '#f08175'},
            warning: {main: '#e7b45f'},
            success: {main: '#5bcb91'},
            info: {main: '#7eb4d6'},
            background: {default: '#101614', paper: '#171d1a'},
            text: {primary: '#e8eeeb', secondary: '#9aa9a2', disabled: '#6f7f78'},
            divider: '#28332f',
            action: {
                hover: 'rgba(232, 238, 235, 0.05)',
                selected: 'rgba(79, 190, 147, 0.14)',
                disabled: 'rgba(232, 238, 235, 0.3)',
                disabledBackground: 'rgba(232, 238, 235, 0.1)',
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
        secondary: {main: '#4b7f6d', contrastText: '#ffffff'},
        error: {main: '#c03a2b'},
        warning: {main: '#946200'},
        success: {main: '#248456'},
        info: {main: '#3d6d8f'},
        background: {default: '#f6f8f7', paper: '#ffffff'},
        text: {primary: '#18211d', secondary: '#66756d', disabled: '#97a5a0'},
        divider: '#e3e8e5',
        action: {
            hover: 'rgba(24, 33, 29, 0.04)',
            selected: 'rgba(31, 111, 84, 0.09)',
            disabled: 'rgba(24, 33, 29, 0.32)',
            disabledBackground: 'rgba(24, 33, 29, 0.08)',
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
            button: {textTransform: 'none', fontWeight: 600, letterSpacing: 0},
        },
        shape: {borderRadius: 10},
        shadows: [
            'none',
            dark ? '0 1px 2px rgba(0,0,0,0.32)' : '0 1px 2px rgba(16,24,20,0.05)',
            dark ? '0 2px 6px rgba(0,0,0,0.36)' : '0 2px 6px rgba(16,24,20,0.05)',
            dark ? '0 6px 16px rgba(0,0,0,0.4)' : '0 6px 16px rgba(16,24,20,0.07)',
            dark ? '0 8px 24px rgba(0,0,0,0.44)' : '0 8px 24px rgba(16,24,20,0.09)',
            ...Array.from({length: 20}, () => (dark ? '0 16px 40px rgba(0,0,0,0.5)' : '0 16px 40px rgba(16,24,20,0.12)')),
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
                    rounded: {borderRadius: 14},
                    root: {backgroundImage: 'none'},
                },
            },
            MuiCard: {
                defaultProps: {elevation: 0},
                styleOverrides: {
                    root: {
                        borderRadius: 14,
                        border: `1px solid ${palette.divider}`,
                        backgroundImage: 'none',
                        boxShadow: dark ? '0 1px 2px rgba(0,0,0,0.32)' : '0 1px 2px rgba(16,24,20,0.04)',
                    },
                },
            },
            MuiAppBar: {
                defaultProps: {elevation: 0, color: 'inherit'},
                styleOverrides: {root: {backgroundImage: 'none', boxShadow: 'none'}},
            },
            MuiButton: {
                defaultProps: {disableElevation: true},
                styleOverrides: {
                    root: {
                        minHeight: 38,
                        padding: '6px 14px',
                        borderRadius: 10,
                        whiteSpace: 'nowrap',
                        transition: 'background-color 0.16s ease, border-color 0.16s ease, color 0.16s ease, box-shadow 0.16s ease',
                    },
                    sizeSmall: {minHeight: 32, padding: '4px 10px', fontSize: 13},
                    containedPrimary: {
                        '&:hover': {boxShadow: 'none'},
                    },
                    outlined: {
                        borderColor: palette.divider,
                        '&:hover': {
                            borderColor: dark ? '#3a4842' : '#c3d0c9',
                            backgroundColor: palette.action.hover,
                        },
                    },
                    text: {'&:hover': {backgroundColor: palette.action.hover}},
                },
            },
            MuiIconButton: {
                styleOverrides: {
                    root: {
                        minWidth: 38,
                        minHeight: 38,
                        borderRadius: 10,
                        transition: 'background-color 0.16s ease, color 0.16s ease',
                    },
                },
            },
            MuiListItemButton: {
                styleOverrides: {
                    root: {
                        minHeight: 42,
                        borderRadius: 10,
                        transition: 'background-color 0.16s ease, color 0.16s ease',
                    },
                },
            },
            MuiListItemIcon: {styleOverrides: {root: {color: 'inherit'}}},
            MuiTextField: {defaultProps: {size: 'small'}},
            MuiFormControl: {defaultProps: {size: 'small'}},
            MuiOutlinedInput: {
                styleOverrides: {
                    root: {
                        borderRadius: 10,
                        backgroundColor: palette.background.paper,
                        transition: 'background-color 0.16s ease, box-shadow 0.16s ease',
                        '&:hover .MuiOutlinedInput-notchedOutline': {
                            borderColor: palette.text.secondary,
                        },
                        '&.Mui-focused': {
                            boxShadow: dark
                                ? '0 0 0 3px rgba(79, 190, 147, 0.14)'
                                : '0 0 0 3px rgba(31, 111, 84, 0.1)',
                        },
                    },
                    notchedOutline: {borderColor: palette.divider},
                },
            },
            MuiDialog: {
                styleOverrides: {
                    paper: {
                        borderRadius: 16,
                        border: `1px solid ${palette.divider}`,
                        boxShadow: dark ? '0 20px 56px rgba(0,0,0,0.5)' : '0 20px 56px rgba(16,24,20,0.16)',
                    },
                },
            },
            MuiDialogTitle: {
                styleOverrides: {root: {fontSize: 17, fontWeight: 700, padding: '18px 20px 10px'}},
            },
            MuiDialogContent: {styleOverrides: {root: {padding: '8px 20px'}}},
            MuiDialogActions: {styleOverrides: {root: {padding: '12px 20px 18px', gap: 8}}},
            MuiChip: {
                styleOverrides: {
                    root: {borderRadius: 8, fontWeight: 500},
                },
            },
            MuiDivider: {styleOverrides: {root: {borderColor: palette.divider}}},
            MuiMenu: {
                styleOverrides: {
                    paper: {
                        borderRadius: 12,
                        border: `1px solid ${palette.divider}`,
                        boxShadow: dark ? '0 8px 28px rgba(0,0,0,0.45)' : '0 8px 28px rgba(16,24,20,0.12)',
                    },
                },
            },
            MuiMenuItem: {
                styleOverrides: {root: {borderRadius: 6, margin: '2px 6px', minHeight: 38}},
            },
            MuiTooltip: {
                styleOverrides: {
                    tooltip: {borderRadius: 8, fontSize: 12, padding: '6px 10px'},
                },
            },
            MuiSwitch: {
                styleOverrides: {root: {padding: 8}},
            },
        },
    });
}
