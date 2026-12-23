import {useSyncExternalStore} from 'react';

export const EQ_BANDS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];

export const EQ_PRESETS = {
    flat: {label: '原声', bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]},
    pop: {label: '流行', bands: [-1, 0, 1, 2, 3, 3, 2, 1, 0, -1]},
    rock: {label: '摇滚', bands: [3, 2, 1, 0, -1, 0, 1, 2, 3, 3]},
    classical: {label: '古典', bands: [2, 1, 0, 0, 0, 0, -1, -1, 2, 3]},
    jazz: {label: '爵士', bands: [2, 1, 0, 1, 2, 2, 1, 0, 1, 2]},
    bass: {label: '低音增强', bands: [5, 4, 3, 2, 0, 0, 0, 0, 0, 0]},
    vocal: {label: '人声增强', bands: [-1, -2, -1, 0, 2, 4, 4, 2, 1, 0]},
    electronic: {label: '电子', bands: [3, 2, 0, -1, -2, 0, 2, 3, 4, 4]},
};

export const EQ_GAIN_MIN = -12;
export const EQ_GAIN_MAX = 12;

const DEFAULT_STATE = {
    enabled: false,
    preset: 'flat',
    bands: [...EQ_PRESETS.flat.bands],
    preamp: 0,
};

function clamp(value, min, max) {
    const n = Number(value);
    if (!Number.isFinite(n)) return 0;
    return Math.min(max, Math.max(min, n));
}

export function normalizeAudioFx(value) {
    let data = value;
    if (typeof value === 'string') {
        try {
            data = JSON.parse(value);
        } catch {
            data = {};
        }
    }
    if (!data || typeof data !== 'object') data = {};
    const presetKey = data.preset === 'custom'
        ? 'custom'
        : (EQ_PRESETS[data.preset] ? data.preset : 'flat');
    const sourceBands = Array.isArray(data.bands) && data.bands.length === EQ_BANDS.length
        ? data.bands
        : (EQ_PRESETS[presetKey] || EQ_PRESETS.flat).bands;
    const bands = sourceBands.map((gain) => clamp(gain, EQ_GAIN_MIN, EQ_GAIN_MAX));
    return {
        enabled: data.enabled === true,
        preset: presetKey,
        bands,
        preamp: clamp(data.preamp, -6, 6),
    };
}

let state = {...DEFAULT_STATE, bands: [...DEFAULT_STATE.bands]};
const listeners = new Set();
let audioElement = null;
let context = null;
let sourceNode = null;
let preampNode = null;
let filterNodes = [];
let graphRoute = 'none';
let changeHandler = null;
let graphFailed = false;

function notify() {
    listeners.forEach((listener) => listener());
}

function persist() {
    if (typeof changeHandler === 'function') {
        try {
            changeHandler({...state, bands: [...state.bands]});
        } catch {
            /* 持久化失败不影响播放 */
        }
    }
}

export function subscribeAudioFx(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

export function getAudioFxState() {
    return state;
}

export function useAudioFx() {
    return useSyncExternalStore(subscribeAudioFx, getAudioFxState, getAudioFxState);
}

export function configureAudioFx({onChange} = {}) {
    changeHandler = typeof onChange === 'function' ? onChange : null;
}

export function loadAudioFx(value) {
    state = normalizeAudioFx(value);
    applyAudioFx();
    notify();
}

export function attachAudioFx(audio) {
    audioElement = audio;
    applyAudioFx();
}

function teardownGraph() {
    try {
        sourceNode?.disconnect();
    } catch {
        /* ignore */
    }
    try {
        preampNode?.disconnect();
    } catch {
        /* ignore */
    }
    filterNodes.forEach((node) => {
        try {
            node.disconnect();
        } catch {
            /* ignore */
        }
    });
    context = null;
    sourceNode = null;
    preampNode = null;
    filterNodes = [];
    graphRoute = 'none';
}

function ensureGraph() {
    if (context && sourceNode && filterNodes.length) return true;
    if (!audioElement || graphFailed || typeof window === 'undefined') return false;
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) {
        graphFailed = true;
        return false;
    }
    try {
        context = new AudioContextClass();
        sourceNode = context.createMediaElementSource(audioElement);
        preampNode = context.createGain();
        preampNode.gain.value = 1;
        filterNodes = EQ_BANDS.map((frequency, index) => {
            const filter = context.createBiquadFilter();
            filter.type = index === 0 ? 'lowshelf' : (index === EQ_BANDS.length - 1 ? 'highshelf' : 'peaking');
            filter.frequency.value = frequency;
            filter.Q.value = 1;
            filter.gain.value = 0;
            return filter;
        });
        let node = sourceNode;
        node.connect(preampNode);
        node = preampNode;
        for (const filter of filterNodes) {
            node.connect(filter);
            node = filter;
        }
        graphRoute = 'none';
        context.onstatechange = () => {
            applyRoute();
        };
        return true;
    } catch {
        teardownGraph();
        graphFailed = true;
        return false;
    }
}

function applyRoute() {
    if (!context || !sourceNode || !preampNode || !filterNodes.length) return;
    const last = filterNodes[filterNodes.length - 1];
    const shouldUseFx = state.enabled && context.state === 'running';
    if (shouldUseFx) {
        if (graphRoute !== 'fx') {
            try {
                sourceNode.disconnect();
            } catch {
                /* ignore */
            }
            try {
                last.disconnect();
            } catch {
                /* ignore */
            }
            try {
                sourceNode.connect(preampNode);
                last.connect(context.destination);
            } catch {
                /* ignore */
            }
            graphRoute = 'fx';
        }
        return;
    }
    if (graphRoute !== 'bypass') {
        try {
            sourceNode.disconnect();
        } catch {
            /* ignore */
        }
        try {
            last.disconnect();
        } catch {
            /* ignore */
        }
        try {
            sourceNode.connect(context.destination);
        } catch {
            /* ignore */
        }
        graphRoute = 'bypass';
    }
}

function applyAudioFx() {
    if (state.enabled && !graphFailed) {
        ensureGraph();
        if (context && context.state === 'suspended') {
            context.resume().catch(() => {});
        }
    }
    if (!context || !preampNode || !filterNodes.length) return;
    const preampLinear = Math.pow(10, state.preamp / 20);
    preampNode.gain.setValueAtTime(preampLinear, context.currentTime);
    filterNodes.forEach((filter, index) => {
        const gain = state.enabled ? state.bands[index] || 0 : 0;
        filter.gain.setTargetAtTime(gain, context.currentTime, 0.015);
    });
    applyRoute();
}

export function resumeAudioFx() {
    if (!context) return;
    if (context.state === 'suspended') {
        context.resume().then(() => applyRoute()).catch(() => {});
    } else {
        applyRoute();
    }
}

export function setAudioFxEnabled(enabled) {
    const next = !!enabled;
    if (next && graphFailed) return false;
    state = {...state, enabled: next};
    applyAudioFx();
    notify();
    persist();
    return true;
}

export function setAudioFxPreset(presetKey) {
    const preset = EQ_PRESETS[presetKey] || EQ_PRESETS.flat;
    state = {
        ...state,
        preset: EQ_PRESETS[presetKey] ? presetKey : 'flat',
        bands: [...preset.bands],
    };
    applyAudioFx();
    notify();
    persist();
}

export function setAudioFxBand(index, gain) {
    if (index < 0 || index >= EQ_BANDS.length) return;
    const bands = [...state.bands];
    bands[index] = clamp(gain, EQ_GAIN_MIN, EQ_GAIN_MAX);
    state = {...state, preset: 'custom', bands};
    applyAudioFx();
    notify();
    persist();
}

export function setAudioFxPreamp(value) {
    state = {...state, preamp: clamp(value, -6, 6)};
    applyAudioFx();
    notify();
    persist();
}

export function resetAudioFx() {
    state = {...DEFAULT_STATE, bands: [...DEFAULT_STATE.bands]};
    applyAudioFx();
    notify();
    persist();
}

export function audioFxGraphFailed() {
    return graphFailed;
}
