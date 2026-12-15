import React from 'react'
import {Button} from 'antd'
import CloseOutlined from '@ant-design/icons/CloseOutlined'
import DownloadOutlined from '@ant-design/icons/DownloadOutlined'
import ZoomInOutlined from '@ant-design/icons/ZoomInOutlined'
import ZoomOutOutlined from '@ant-design/icons/ZoomOutOutlined'
import {downloadImage} from '../../pages/book/imagePreview'

const MIN_SCALE = 1
const MAX_SCALE = 6
const DOUBLE_TAP_SCALE = 2.5
const TAP_MAX_DELAY = 350
const TAP_MAX_DISTANCE = 8
const DOUBLE_TAP_DELAY = 320
const DOUBLE_TAP_DISTANCE = 36

function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value))
}

/**
 * 阅读器图片预览：支持双指 / 滚轮 / 按钮缩放、拖动平移、双击放大。
 * 缩放范围以「适应屏幕」为 100%，平移限制在图片范围内，避免把图片拖出视野。
 */
export default function ImageViewer({src, alt = '图片', name = '图片', onClose}) {
    const canvasRef = React.useRef(null)
    const imgRef = React.useRef(null)
    const [zoom, setZoom] = React.useState({scale: MIN_SCALE, x: 0, y: 0})
    const zoomRef = React.useRef(zoom)
    const pointersRef = React.useRef(new Map())
    const gestureRef = React.useRef(null)
    const lastTapRef = React.useRef({time: 0, x: 0, y: 0})
    const [dragging, setDragging] = React.useState(false)
    const zoomAtRef = React.useRef(null)

    const clampTransform = React.useCallback(next => {
        const img = imgRef.current
        const canvas = canvasRef.current
        const scale = clamp(next.scale, MIN_SCALE, MAX_SCALE)
        if (!img || !canvas) return {scale, x: next.x, y: next.y}
        const baseWidth = img.offsetWidth
        const baseHeight = img.offsetHeight
        const maxX = Math.max(0, (baseWidth * scale - canvas.clientWidth) / 2)
        const maxY = Math.max(0, (baseHeight * scale - canvas.clientHeight) / 2)
        return {
            scale,
            x: clamp(next.x, -maxX, maxX),
            y: clamp(next.y, -maxY, maxY),
        }
    }, [])

    const applyTransform = React.useCallback(next => {
        const clamped = clampTransform(next)
        zoomRef.current = clamped
        setZoom(clamped)
    }, [clampTransform])

    /** 以画布中心为原点的坐标；图片未变换时中心与画布中心重合 */
    const pointOf = React.useCallback((clientX, clientY) => {
        const canvas = canvasRef.current
        if (!canvas) return {x: 0, y: 0}
        const rect = canvas.getBoundingClientRect()
        return {
            x: clientX - rect.left - rect.width / 2,
            y: clientY - rect.top - rect.height / 2,
        }
    }, [])

    const zoomAt = React.useCallback((factor, point) => {
        const current = zoomRef.current
        const scale = clamp(current.scale * factor, MIN_SCALE, MAX_SCALE)
        if (Math.abs(scale - current.scale) < .001) return
        const ratio = scale / current.scale
        // 保持焦点（双指中心 / 鼠标位置）对应的图片内容不动
        applyTransform({
            scale,
            x: point.x - ratio * (point.x - current.x),
            y: point.y - ratio * (point.y - current.y),
        })
    }, [applyTransform])
    zoomAtRef.current = zoomAt

    const resetZoom = React.useCallback(() => {
        applyTransform({scale: MIN_SCALE, x: 0, y: 0})
    }, [applyTransform])

    React.useEffect(() => {
        const canvas = canvasRef.current
        if (!canvas) return undefined
        const onWheel = e => {
            e.preventDefault()
            const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? canvas.clientHeight : 1
            const delta = clamp(e.deltaY * unit, -300, 300)
            const factor = Math.exp(-delta * .0015)
            zoomAtRef.current(factor, pointOf(e.clientX, e.clientY))
        }
        canvas.addEventListener('wheel', onWheel, {passive: false})
        return () => canvas.removeEventListener('wheel', onWheel)
    }, [pointOf])

    React.useEffect(() => {
        const onResize = () => applyTransform(zoomRef.current)
        window.addEventListener('resize', onResize)
        return () => window.removeEventListener('resize', onResize)
    }, [applyTransform])

    React.useEffect(() => {
        const onKey = e => {
            if (e.key === 'Escape') {
                e.preventDefault()
                onClose?.()
            } else if (e.key === '+' || e.key === '=') {
                e.preventDefault()
                zoomAtRef.current(1.25, {x: 0, y: 0})
            } else if (e.key === '-' || e.key === '_') {
                e.preventDefault()
                zoomAtRef.current(.8, {x: 0, y: 0})
            } else if (e.key === '0') {
                e.preventDefault()
                resetZoom()
            }
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
    }, [onClose, resetZoom])

    const startPinch = React.useCallback(() => {
        const points = Array.from(pointersRef.current.values())
        if (points.length < 2) return
        const [a, b] = points
        const center = pointOf((a.x + b.x) / 2, (a.y + b.y) / 2)
        const distance = Math.max(1, Math.hypot(b.x - a.x, b.y - a.y))
        const current = zoomRef.current
        gestureRef.current = {
            type: 'pinch',
            startDistance: distance,
            startPoint: center,
            startScale: current.scale,
            startX: current.x,
            startY: current.y,
        }
        lastTapRef.current = {time: 0, x: 0, y: 0}
        setDragging(true)
    }, [pointOf])

    const startPan = React.useCallback((pointerId, clientX, clientY, moved = false) => {
        const current = zoomRef.current
        gestureRef.current = {
            type: 'pan',
            pointerId,
            startPoint: pointOf(clientX, clientY),
            startX: current.x,
            startY: current.y,
            moved,
            downTime: performance.now(),
            downX: clientX,
            downY: clientY,
        }
    }, [pointOf])

    const onPointerDown = e => {
        if (e.pointerType === 'mouse' && e.button !== 0) return
        const canvas = canvasRef.current
        if (!canvas) return
        try {
            canvas.setPointerCapture(e.pointerId)
        } catch {
            /* 部分浏览器不支持捕获 */
        }
        pointersRef.current.set(e.pointerId, {x: e.clientX, y: e.clientY})
        if (pointersRef.current.size === 1) {
            startPan(e.pointerId, e.clientX, e.clientY)
            gestureRef.current.onImage = e.target === imgRef.current
        } else if (pointersRef.current.size === 2) {
            startPinch()
            if (gestureRef.current) gestureRef.current.onImage = true
        }
    }

    const onPointerMove = e => {
        if (!pointersRef.current.has(e.pointerId)) return
        pointersRef.current.set(e.pointerId, {x: e.clientX, y: e.clientY})
        const gesture = gestureRef.current
        if (!gesture) return
        if (gesture.type === 'pan' && pointersRef.current.size === 1) {
            const point = pointOf(e.clientX, e.clientY)
            const dx = point.x - gesture.startPoint.x
            const dy = point.y - gesture.startPoint.y
            if (!gesture.moved && Math.hypot(dx, dy) > TAP_MAX_DISTANCE) {
                gesture.moved = true
                setDragging(true)
            }
            if (gesture.moved) {
                applyTransform({
                    scale: zoomRef.current.scale,
                    x: gesture.startX + dx,
                    y: gesture.startY + dy,
                })
            }
        } else if (gesture.type === 'pinch' && pointersRef.current.size >= 2) {
            const [a, b] = Array.from(pointersRef.current.values())
            const center = pointOf((a.x + b.x) / 2, (a.y + b.y) / 2)
            const distance = Math.max(1, Math.hypot(b.x - a.x, b.y - a.y))
            const scale = clamp(gesture.startScale * (distance / gesture.startDistance), MIN_SCALE, MAX_SCALE)
            const ratio = scale / gesture.startScale
            applyTransform({
                scale,
                x: center.x - ratio * (gesture.startPoint.x - gesture.startX),
                y: center.y - ratio * (gesture.startPoint.y - gesture.startY),
            })
        }
    }

    const finishPointer = (e, cancelled = false) => {
        if (!pointersRef.current.delete(e.pointerId)) return
        try {
            canvasRef.current?.releasePointerCapture(e.pointerId)
        } catch {
            /* 已释放 */
        }
        const remaining = Array.from(pointersRef.current.entries())
        if (remaining.length === 1) {
            const [pointerId, point] = remaining[0]
            const wasPinch = gestureRef.current?.type === 'pinch'
            startPan(pointerId, point.x, point.y, wasPinch)
            setDragging(wasPinch && zoomRef.current.scale > MIN_SCALE)
            return
        }
        if (remaining.length >= 2) {
            startPinch()
            return
        }

        const gesture = gestureRef.current
        gestureRef.current = null
        setDragging(false)
        if (cancelled || !gesture || gesture.type !== 'pan' || gesture.moved) return

        const duration = performance.now() - gesture.downTime
        const distance = Math.hypot(e.clientX - gesture.downX, e.clientY - gesture.downY)
        if (duration > TAP_MAX_DELAY || distance > TAP_MAX_DISTANCE) return

        if (!gesture.onImage) {
            onClose?.()
            return
        }

        const now = performance.now()
        const last = lastTapRef.current
        const isDoubleTap = now - last.time < DOUBLE_TAP_DELAY
            && Math.hypot(e.clientX - last.x, e.clientY - last.y) < DOUBLE_TAP_DISTANCE
        if (!isDoubleTap) {
            lastTapRef.current = {time: now, x: e.clientX, y: e.clientY}
            return
        }
        lastTapRef.current = {time: 0, x: 0, y: 0}
        if (zoomRef.current.scale > MIN_SCALE + .01) {
            resetZoom()
        } else {
            const point = pointOf(e.clientX, e.clientY)
            applyTransform({
                scale: DOUBLE_TAP_SCALE,
                x: point.x * (1 - DOUBLE_TAP_SCALE),
                y: point.y * (1 - DOUBLE_TAP_SCALE),
            })
        }
    }

    const zoomBy = factor => {
        zoomAt(factor, {x: 0, y: 0})
    }

    const zoomed = zoom.scale > MIN_SCALE + .01
    const percent = Math.round(zoom.scale * 100)

    return (
        <div className='reader-image-viewer' role='dialog' aria-modal='true' aria-label='图片预览'>
            <div className='reader-image-viewer-bar'>
                <Button className='reader-image-viewer-btn' icon={<DownloadOutlined/>}
                        onClick={() => downloadImage(src, name)}>下载</Button>
                <Button className='reader-image-viewer-btn' icon={<CloseOutlined/>} aria-label='关闭'
                        onClick={onClose}/>
            </div>
            <div className='reader-image-viewer-stage'
                 onClick={e => {
                     if (e.target === e.currentTarget) onClose?.()
                 }}>
                <div className={`reader-image-viewer-canvas${zoomed ? ' is-zoomed' : ''}${dragging ? ' is-dragging' : ''}`}
                     ref={canvasRef}
                     onPointerDown={onPointerDown}
                     onPointerMove={onPointerMove}
                     onPointerUp={e => finishPointer(e)}
                     onPointerCancel={e => finishPointer(e, true)}>
                    <img ref={imgRef}
                         src={src}
                         alt={alt}
                         draggable={false}
                         onLoad={() => applyTransform(zoomRef.current)}
                         style={{
                             transform: `translate3d(${zoom.x}px, ${zoom.y}px, 0) scale(${zoom.scale})`,
                         }}/>
                </div>
            </div>
            <div className='reader-image-viewer-zoom'>
                <Button className='reader-image-viewer-btn' icon={<ZoomOutOutlined/>} aria-label='缩小'
                        disabled={zoom.scale <= MIN_SCALE + .001}
                        onClick={() => zoomBy(.8)}/>
                <button type='button' className='reader-image-viewer-zoom-value'
                        title='恢复适应屏幕' aria-label={`当前缩放 ${percent}%，点击恢复适应屏幕`}
                        onClick={resetZoom}>{percent}%</button>
                <Button className='reader-image-viewer-btn' icon={<ZoomInOutlined/>} aria-label='放大'
                        disabled={zoom.scale >= MAX_SCALE - .001}
                        onClick={() => zoomBy(1.25)}/>
            </div>
        </div>
    )
}
