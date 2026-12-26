import {createTheme} from '@mui/material/styles';

const fontFamily = '"Noto Sans CJK SC", "PingFang SC", "Microsoft YaHei", system-ui, -apple-system, sans-serif';

const theme = createTheme({
    palette: {
        mode: 'light',
        primary: {
            main: '#1f6f54',
            dark: '#1b624a',
            light: '#35806b',
            contrastText: '#ffffff',
        },
        secondary: {
            main: '#4b7f6d',
        },
        error: {
            main: '#c0392b',
        },
        warning: {
            main: '#c8860d',
        },
        success: {
            main: '#2f8f5b',
        },
        background: {
            default: '#f4f6f4',
            paper: '#ffffff',
        },
        text: {
            primary: '#1f2a24',
            secondary: '#5a6a61',
        },
        divider: '#e2e7e3',
    },
    typography: {
        fontFamily,
        fontSize: 14,
        button: {
            textTransform: 'none',
            fontWeight: 600,
        },
    },
    shape: {
        borderRadius: 12,
    },
    components: {
        MuiCssBaseline: {
            styleOverrides: {
                body: {
                    fontFamily,
                    backgroundColor: '#f4f6f4',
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
                    borderRadius: 10,
                    whiteSpace: 'nowrap',
                },
                sizeSmall: {
                    minHeight: 32,
                },
            },
        },
        MuiIconButton: {
            styleOverrides: {
                root: {
                    minWidth: 40,
                    minHeight: 40,
                },
            },
        },
        MuiListItemButton: {
            styleOverrides: {
                root: {
                    minHeight: 44,
                    borderRadius: 10,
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
                    borderRadius: 10,
                    backgroundColor: '#ffffff',
                },
            },
        },
        MuiDialog: {
            styleOverrides: {
                paper: {
                    borderRadius: 18,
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
        MuiTooltip: {
            defaultProps: {
                arrow: true,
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
        MuiPaper: {
            styleOverrides: {
                rounded: {
                    borderRadius: 14,
                },
            },
        },
    },
});

export default theme;
