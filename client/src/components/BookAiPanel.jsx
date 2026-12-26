import React, {
    forwardRef,
    useCallback,
    useEffect,
    useImperativeHandle,
    useRef,
    useState,
} from 'react';
import {IonButton, IonTextarea} from '@ionic/react';
import {api, errorText} from '../api.js';
import {useAndroidBack} from '../useAndroidBack.js';
import {normalizeBookContext, normalizeSelectionText} from '../readerAi.js';

let nextMessageId = 1;

function nextId(prefix = 'm') {
    nextMessageId += 1;
    return `${prefix}-${Date.now()}-${nextMessageId}`;
}

function displayText(mode, question, quote) {
    if (mode === 'translate') return quote ? '翻译这段文字' : '翻译当前内容';
    if (mode === 'explain') return quote ? '解释这段文字' : '解释当前内容';
    if (mode === 'summarize') return quote ? '总结这段文字' : '总结当前内容';
    return question;
}

async function copyText(text) {
    try {
        await navigator.clipboard.writeText(text);
        return true;
    } catch {
        /* 部分 WebView 需要回退到 execCommand */
    }
    try {
        const area = document.createElement('textarea');
        area.value = text;
        area.style.position = 'fixed';
        area.style.left = '-9999px';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        const ok = document.execCommand('copy');
        area.remove();
        return ok;
    } catch {
        return false;
    }
}

export function ReaderSelectionBar({selection, onExplain, onTranslate, onAttach}) {
    if (!selection?.text) return null;
    return (
        <div
            className="reader-selection-bar"
            role="toolbar"
            aria-label="划词伴读"
            style={{left: `${selection.x}px`, top: `${selection.y}px`}}
            onMouseDown={(event) => event.preventDefault()}
        >
            <IonButton fill="clear" size="small" className="reader-selection-btn" onClick={onExplain}>解释</IonButton>
            <IonButton fill="clear" size="small" className="reader-selection-btn" onClick={onTranslate}>翻译</IonButton>
            <IonButton fill="clear" size="small" className="reader-selection-btn is-primary" onClick={onAttach}>问伴读</IonButton>
        </div>
    );
}

const BookAiPanel = forwardRef(function BookAiPanel({book, chapterTitle, getContext, onOpenChange}, ref) {
    const [open, setOpen] = useState(false);
    const [messages, setMessages] = useState([]);
    const [pendingQuote, setPendingQuote] = useState('');
    const [input, setInput] = useState('');
    const [loading, setLoading] = useState(false);
    const [copiedId, setCopiedId] = useState('');

    const listRef = useRef(null);
    const inputRef = useRef(null);
    const loadingRef = useRef(false);
    const requestSeqRef = useRef(0);
    const copyTimerRef = useRef(0);
    const bookRef = useRef(book);
    const chapterTitleRef = useRef(chapterTitle);
    const getContextRef = useRef(getContext);
    const onOpenChangeRef = useRef(onOpenChange);

    useEffect(() => {
        bookRef.current = book;
        chapterTitleRef.current = chapterTitle;
        getContextRef.current = getContext;
        onOpenChangeRef.current = onOpenChange;
    }, [book, chapterTitle, getContext, onOpenChange]);

    useEffect(() => {
        onOpenChangeRef.current?.(open);
    }, [open]);

    useEffect(() => () => {
        requestSeqRef.current += 1;
        if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
    }, []);

    useAndroidBack(() => {
        setOpen(false);
        return true;
    }, {enabled: open, priority: 60});

    useEffect(() => {
        if (!open) return undefined;
        const onKey = (event) => {
            if (event.key === 'Escape') setOpen(false);
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [open]);

    useEffect(() => {
        if (!open) return;
        const el = listRef.current;
        if (el) el.scrollTop = el.scrollHeight;
    }, [open, messages, loading]);

    const send = useCallback(async ({mode = 'ask', question = '', quoteOverride} = {}) => {
        if (loadingRef.current) return;
        const quote = normalizeSelectionText(
            quoteOverride !== undefined ? quoteOverride : pendingQuote,
        );
        const trimmedQuestion = String(question || '').trim();
        if (mode === 'ask' && !trimmedQuestion) return;
        const seq = requestSeqRef.current + 1;
        requestSeqRef.current = seq;
        loadingRef.current = true;
        setLoading(true);
        const history = messages
            .filter((item) => !item.error)
            .slice(-8)
            .map((item) => ({
                role: item.role,
                content: item.role === 'user' && item.quote
                    ? `${item.content}\n选中文字：${String(item.quote).slice(0, 1000)}`
                    : item.content,
            }));
        const userMessage = {
            id: nextId('u'),
            role: 'user',
            content: displayText(mode, trimmedQuestion, quote),
            quote,
        };
        setMessages((prev) => [...prev, userMessage]);
        setInput('');
        try {
            let contextInfo = null;
            try {
                contextInfo = await getContextRef.current?.(quote);
            } catch {
                contextInfo = null;
            }
            if (seq !== requestSeqRef.current) return;
            const context = normalizeBookContext(contextInfo?.context || '');
            if (mode !== 'ask' && !quote && !context) {
                throw new Error('未读取到当前页或章节文字，可能是扫描版 PDF；可以直接输入问题让我回答。');
            }
            const result = await api.bookAiAsk({
                bookTitle: bookRef.current?.title || '',
                chapterTitle: contextInfo?.chapterTitle || chapterTitleRef.current || '',
                mode,
                selectedText: quote,
                context,
                question: trimmedQuestion,
                history,
            });
            if (seq !== requestSeqRef.current) return;
            const answer = String(result?.answer || '').trim();
            if (!answer) throw new Error('AI 没有返回内容');
            setMessages((prev) => [...prev, {
                id: nextId('a'),
                role: 'assistant',
                content: answer,
            }]);
        } catch (err) {
            if (seq !== requestSeqRef.current) return;
            setMessages((prev) => [...prev, {
                id: nextId('a'),
                role: 'assistant',
                content: errorText(err),
                error: true,
            }]);
        } finally {
            if (seq === requestSeqRef.current) {
                loadingRef.current = false;
                setLoading(false);
            }
        }
    }, [messages, pendingQuote]);

    const clearChat = useCallback(() => {
        requestSeqRef.current += 1;
        loadingRef.current = false;
        setLoading(false);
        setMessages([]);
        setPendingQuote('');
        setInput('');
        setCopiedId('');
    }, []);

    const supersedePending = useCallback(() => {
        if (!loadingRef.current) return;
        requestSeqRef.current += 1;
        loadingRef.current = false;
        setLoading(false);
    }, []);

    const attachSelection = useCallback((text) => {
        const clean = normalizeSelectionText(text);
        if (!clean) return;
        supersedePending();
        setPendingQuote(clean);
        setOpen(true);
        window.setTimeout(() => {
            inputRef.current?.setFocus?.();
            inputRef.current?.focus?.();
        }, 80);
    }, [supersedePending]);

    const runAction = useCallback((mode, text) => {
        const clean = normalizeSelectionText(text);
        if (!clean) return;
        supersedePending();
        setPendingQuote(clean);
        setOpen(true);
        void send({mode, quoteOverride: clean});
    }, [send, supersedePending]);

    useImperativeHandle(ref, () => ({
        open() {
            setOpen(true);
        },
        attach: attachSelection,
        run: runAction,
    }), [attachSelection, runAction]);

    const copyMessage = useCallback(async (message) => {
        const ok = await copyText(message.content || '');
        if (!ok) return;
        setCopiedId(message.id);
        if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = window.setTimeout(() => setCopiedId(''), 1500);
    }, []);

    if (!open) return null;
    const isPdf = String(book?.format || '').toLowerCase() === 'pdf';
    const scopeLabel = isPdf ? '本页' : '当前内容';
    const subtitle = [book?.title, chapterTitle].filter(Boolean).join(' · ');

    return (
        <div
            className="reader-ai-mask"
            onMouseDown={(event) => {
                if (event.target === event.currentTarget) setOpen(false);
            }}
        >
            <aside className="reader-ai-panel" role="dialog" aria-label="AI 伴读">
                <div className="reader-ai-head">
                    <div className="reader-ai-head-text">
                        <div className="reader-ai-title">AI 伴读</div>
                        <div className="reader-ai-sub">{subtitle || '当前书籍'}</div>
                    </div>
                    <IonButton
                        fill="clear"
                        size="small"
                        className="reader-ai-head-btn"
                        onClick={clearChat}
                        disabled={!messages.length && !loading && !pendingQuote}
                        title="清空对话"
                    >
                        清空
                    </IonButton>
                    <IonButton
                        fill="clear"
                        size="small"
                        className="reader-ai-close"
                        onClick={() => setOpen(false)}
                        aria-label="关闭伴读"
                    >
                        ×
                    </IonButton>
                </div>

                <div className="reader-ai-messages" ref={listRef}>
                    {!messages.length && !loading ? (
                        <div className="reader-ai-welcome">
                            <div className="reader-ai-welcome-title">和书一起读</div>
                            <p>
                                在正文中选中文字可「解释」或「翻译」；也可以直接提问，
                                我会结合当前{isPdf ? '页面' : '章节'}内容回答。
                            </p>
                            <div className="reader-ai-quick">
                                <IonButton fill="clear" size="small" className="reader-ai-quick-btn" onClick={() => send({mode: 'summarize'})}>总结{scopeLabel}</IonButton>
                                <IonButton fill="clear" size="small" className="reader-ai-quick-btn" onClick={() => send({mode: 'explain'})}>解释{scopeLabel}</IonButton>
                                <IonButton fill="clear" size="small" className="reader-ai-quick-btn" onClick={() => send({mode: 'translate'})}>翻译{scopeLabel}</IonButton>
                            </div>
                        </div>
                    ) : null}

                    {messages.map((message) => (
                        <div
                            key={message.id}
                            className={`reader-ai-msg ${message.role} ${message.error ? 'is-error' : ''}`.trim()}
                        >
                            {message.quote ? (
                                <div className="reader-ai-quote" title={message.quote}>
                                    {message.quote}
                                </div>
                            ) : null}
                            <div className="reader-ai-text">{message.content}</div>
                            {message.role === 'assistant' && !message.error ? (
                                <IonButton
                                    fill="clear"
                                    size="small"
                                    className="reader-ai-copy"
                                    onClick={() => copyMessage(message)}
                                >
                                    {copiedId === message.id ? '已复制' : '复制'}
                                </IonButton>
                            ) : null}
                        </div>
                    ))}

                    {loading ? (
                        <div className="reader-ai-msg assistant reader-ai-typing" aria-live="polite">
                            <span/><span/><span/>
                            <em>正在思考…</em>
                        </div>
                    ) : null}
                </div>

                <div className="reader-ai-compose">
                    {pendingQuote && !loading ? (
                        <div className="reader-ai-quick reader-ai-quick-attached">
                            <IonButton fill="clear" size="small" className="reader-ai-quick-btn" onClick={() => send({mode: 'explain'})}>解释这段</IonButton>
                            <IonButton fill="clear" size="small" className="reader-ai-quick-btn" onClick={() => send({mode: 'translate'})}>翻译这段</IonButton>
                            <IonButton fill="clear" size="small" className="reader-ai-quick-btn" onClick={() => send({mode: 'summarize'})}>总结这段</IonButton>
                        </div>
                    ) : null}
                    {pendingQuote ? (
                        <div className="reader-ai-attachment">
                            <div className="reader-ai-attachment-text" title={pendingQuote}>
                                选中：{pendingQuote}
                            </div>
                            <IonButton
                                fill="clear"
                                size="small"
                                className="reader-ai-attachment-clear"
                                onClick={() => setPendingQuote('')}
                                aria-label="移除选中文字"
                            >
                                ×
                            </IonButton>
                        </div>
                    ) : null}
                    <div className="reader-ai-input-row">
                        <IonTextarea
                            ref={inputRef}
                            className="jt-input reader-ai-input"
                            fill="outline"
                            autoGrow
                            rows={2}
                            value={input}
                            onIonInput={(event) => setInput(event.detail.value || '')}
                            onKeyDown={(event) => {
                                if (event.key !== 'Enter' || event.shiftKey) return;
                                if (event.nativeEvent?.isComposing) return;
                                event.preventDefault();
                                const question = input.trim();
                                if (!question || loading) return;
                                setInput('');
                                void send({mode: 'ask', question});
                            }}
                            placeholder="输入问题，例如：这段话是什么意思？"
                            aria-label="向 AI 伴读提问"
                            disabled={loading}
                        />
                        <IonButton
                            className="reader-ai-send"
                            disabled={loading || !input.trim()}
                            onClick={() => {
                                const question = input.trim();
                                if (!question || loading) return;
                                setInput('');
                                void send({mode: 'ask', question});
                            }}
                        >
                            发送
                        </IonButton>
                    </div>
                </div>
            </aside>
        </div>
    );
});

export default BookAiPanel;
