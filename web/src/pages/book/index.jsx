import React from 'react'
import ShelfPage from './shelf'

export const pageMeta = {title: '书架'}

/** 书架入口：直接展示书架列表。 */
export default function BookEntry() {
    return <ShelfPage/>
}
