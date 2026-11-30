/**
 * 已解锁笔记的密码缓存。
 *
 * <p>只保存在当前页面会话的 JS 内存里：详情页解锁后进入编辑页无需重复输入；
 * 刷新页面或关闭标签页即清空，密码不会写入 localStorage / sessionStorage。</p>
 */
const passwords = new Map()

export function rememberPassword(id, password) {
    if (id && password) passwords.set(String(id), String(password))
}

export function getRememberedPassword(id) {
    if (!id) return ''
    return passwords.get(String(id)) || ''
}

export function forgetPassword(id) {
    if (id) passwords.delete(String(id))
}
