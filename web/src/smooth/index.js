import {installNetworkProgress} from './networkProgress';
import {installScrollMemory} from './scrollMemory';
import './smooth.css';

/**
 * 页面已静态打包（无 lazyload 分块），这里只保留：
 * 1. 页面重新挂载时恢复滚动位置；
 * 2. 真实网络请求只在顶部显示细进度条，不阻塞页面操作。
 */
export function installSmooth() {
    installNetworkProgress();
    installScrollMemory();
}
