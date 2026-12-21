import React from 'react'
import {history} from '@jiangood/open-admin'

/** 旧入口兼容：专栏已合并进「知识星球」单一入口。 */
export default class ZsxqColumnsRedirect extends React.Component {
    componentDidMount() {
        history.replace('/zsxq?tab=columns')
    }

    render() {
        return null
    }
}
