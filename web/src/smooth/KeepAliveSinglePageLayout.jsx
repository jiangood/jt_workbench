import React from 'react';
import {history} from '@jiangood/open-admin/src/framework/router/history.ts';
import {PageFrame} from '@jiangood/open-admin/src/framework/router/PageFrame.tsx';
import {matchRoute} from '@jiangood/open-admin/src/framework/router/matcher.ts';
import {setPageTitle} from '@jiangood/open-admin/src/framework/utils/TitleUtils.ts';

const MAX_KEPT_PAGES = 6;

/**
 * 移动端单页布局（覆盖 open-admin 默认实现）：
 * 默认实现每次路由变化都会卸载旧页面，返回时页面状态、筛选与滚动位置全部丢失。
 * 这里像原生导航栈一样保留最近访问的页面（隐藏但不卸载），配合请求缓存切页接近原生体验。
 */
export class SinglePageLayout extends React.Component {
    constructor(props) {
        super(props);
        const url = history.location.pathname + history.location.search;
        this.state = {location: history.location, urls: [url]};
    }

    unlisten = null;

    componentDidMount() {
        this.unlisten = history.listen(({location}) => {
            const url = location.pathname + location.search;
            this.setState(prev => {
                let urls = prev.urls;
                if (!urls.includes(url)) {
                    urls = [...urls, url];
                    if (urls.length > MAX_KEPT_PAGES) {
                        urls = urls.slice(urls.length - MAX_KEPT_PAGES);
                    }
                }
                return {location, urls};
            });
        });
        this.syncDocumentTitle();
    }

    componentDidUpdate() {
        this.syncDocumentTitle();
    }

    componentWillUnmount() {
        if (this.unlisten) {
            this.unlisten();
            this.unlisten = null;
        }
    }

    syncDocumentTitle() {
        const {pathname} = this.state.location;
        const label = matchRoute(pathname)?.meta?.title || this.props.pathMenuMap?.[pathname]?.name;
        setPageTitle(label);
    }

    render() {
        const {pathname, search} = this.state.location;
        const activeUrl = pathname + search;
        const urls = this.state.urls.includes(activeUrl)
            ? this.state.urls
            : [...this.state.urls, activeUrl].slice(-MAX_KEPT_PAGES);
        return (
            <div style={{height: '100%'}}>
                {urls.map(url => (
                    <div key={url} style={{
                        height: '100%',
                        display: url === activeUrl ? 'block' : 'none',
                    }}>
                        <PageFrame url={url} show={url === activeUrl}/>
                    </div>
                ))}
            </div>
        );
    }
}

export default SinglePageLayout;
