/**
 * 听书与音乐播放互斥：任一播放器开始播放前，通过这里停止另一个播放器。
 * 独立小模块避免 musicPlayer 与 speechPlayer 相互直接依赖。
 */

let musicStopper = null;
let speechStopper = null;

export function registerMusicStopper(handler) {
    musicStopper = handler;
}

export function registerSpeechStopper(handler) {
    speechStopper = handler;
}

export function stopMusicForSpeech() {
    try {
        musicStopper?.();
    } catch {
        /* ignore */
    }
}

export function stopSpeechForMusic() {
    try {
        speechStopper?.();
    } catch {
        /* ignore */
    }
}
