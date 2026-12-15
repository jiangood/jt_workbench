import React from 'react'

const W = 960
const H = 440
const PAD = {left: 10, right: 66, top: 14, bottom: 24}

/**
 * 轻量 K 线图（SVG 自绘）：蜡烛 + MA40/MA60 + 起涨点/止损线 + 信号日竖线。
 * 不引第三方图表库，避免增加打包体积。
 */
export default function KlineChart({data, startPrice, prevLow, signalDate}) {
    const bars = data?.bars || []
    if (!bars.length) return null

    const ma40 = data?.ma40 || []
    const ma60 = data?.ma60 || []
    const start = startPrice ? Number(startPrice) : null
    const stop = prevLow ? Number(prevLow) : null
    const target = start ? start * 1.32 : null
    const values = []
    bars.forEach(b => {
        values.push(Number(b.high), Number(b.low))
    })
    if (startPrice) values.push(Number(startPrice))
    if (prevLow) values.push(Number(prevLow))
    if (target) values.push(target)
    const rawMin = Math.min(...values)
    const rawMax = Math.max(...values)
    const pad = (rawMax - rawMin) * 0.04 || 0.1
    const min = rawMin - pad
    const max = rawMax + pad

    const innerW = W - PAD.left - PAD.right
    const innerH = H - PAD.top - PAD.bottom
    const step = innerW / bars.length
    const bodyW = Math.max(1.5, step * 0.62)

    const x = (i) => PAD.left + step * (i + 0.5)
    const y = (v) => PAD.top + (max - v) / (max - min) * innerH

    const maPath = (series) => {
        let d = ''
        series.forEach((v, i) => {
            if (v == null) return
            d += `${d ? 'L' : 'M'}${x(i).toFixed(2)},${y(Number(v)).toFixed(2)}`
        })
        return d
    }

    const grid = [0, 0.25, 0.5, 0.75, 1].map((t) => {
        const v = max - (max - min) * t
        return {v, y: y(v)}
    })

    const labelEvery = Math.max(1, Math.round(bars.length / 7))
    const signalIdx = signalDate ? bars.findIndex(b => b.day === signalDate) : -1

    // 模拟入场/离场点：信号后 7 日内触及起涨点买入，+32% 目标或 14 日到期离场（T+1，简化示意）
    let entryIdx = -1
    let exitIdx = -1
    let exitReason = ''
    if (signalIdx >= 0 && start) {
        for (let i = signalIdx + 1; i <= Math.min(bars.length - 1, signalIdx + 7); i++) {
            if (Number(bars[i].low) <= start) {
                entryIdx = i
                break
            }
        }
    }
    if (entryIdx >= 0) {
        const limit = Math.min(bars.length - 1, entryIdx + 14)
        for (let i = entryIdx + 1; i <= limit; i++) {
            if (stop && Number(bars[i].low) <= stop) {
                exitIdx = i
                exitReason = '止损'
                break
            }
            if (target && Number(bars[i].high) >= target) {
                exitIdx = i
                exitReason = '目标'
                break
            }
            if (i === limit) {
                exitIdx = i
                exitReason = '到期'
            }
        }
    }

    return (
        <div className='st-kline'>
            <div className='st-kline-legend'>
                <span className='st-kline-ma40'>MA40</span>
                <span className='st-kline-ma60'>MA60</span>
                {startPrice ? <span className='st-kline-start'>起涨 {Number(startPrice).toFixed(2)}</span> : null}
                {prevLow ? <span className='st-kline-stop'>止损 {Number(prevLow).toFixed(2)}</span> : null}
                <span className='st-kline-range'>{bars[0]?.day} ~ {bars[bars.length - 1]?.day}（{bars.length} 日）</span>
            </div>
            <svg viewBox={`0 0 ${W} ${H}`} className='st-kline-svg' role='img'
                 aria-label={`${data?.name || ''} K线图`}>
                {grid.map((g, i) => (
                    <g key={i}>
                        <line x1={PAD.left} x2={W - PAD.right} y1={g.y} y2={g.y}
                              stroke='#f0f0f0' strokeWidth='1'/>
                        <text x={W - PAD.right + 6} y={g.y + 4} fontSize='11' fill='#8c8c8c'>
                            {g.v.toFixed(2)}
                        </text>
                    </g>
                ))}

                {startPrice ? (
                    <g>
                        <line x1={PAD.left} x2={W - PAD.right} y1={y(Number(startPrice))} y2={y(Number(startPrice))}
                              stroke='#1677ff' strokeDasharray='4 4' strokeWidth='1'/>
                        <text x={W - PAD.right + 6} y={y(Number(startPrice)) + 4} fontSize='10' fill='#1677ff'>
                            起涨 {Number(startPrice).toFixed(2)}
                        </text>
                    </g>
                ) : null}
                {prevLow ? (
                    <g>
                        <line x1={PAD.left} x2={W - PAD.right} y1={y(Number(prevLow))} y2={y(Number(prevLow))}
                              stroke='#cf1322' strokeDasharray='4 4' strokeWidth='1'/>
                        <text x={W - PAD.right + 6} y={y(Number(prevLow)) + 4} fontSize='10' fill='#cf1322'>
                            止损 {Number(prevLow).toFixed(2)}
                        </text>
                    </g>
                ) : null}
                {target ? (
                    <g>
                        <line x1={PAD.left} x2={W - PAD.right} y1={y(target)} y2={y(target)}
                              stroke='#52c41a' strokeDasharray='4 4' strokeWidth='1'/>
                        <text x={W - PAD.right + 6} y={y(target) + 4} fontSize='10' fill='#389e0d'>
                            目标 {target.toFixed(2)}
                        </text>
                    </g>
                ) : null}

                {signalIdx >= 0 ? (
                    <g>
                        <line x1={x(signalIdx)} x2={x(signalIdx)} y1={PAD.top} y2={H - PAD.bottom}
                              stroke='#d46b08' strokeDasharray='3 3' strokeWidth='1'/>
                        <text x={x(signalIdx) + 4} y={PAD.top + 10} fontSize='10' fill='#d46b08'>信号</text>
                    </g>
                ) : null}

                {bars.map((b, i) => {
                    const open = Number(b.open)
                    const close = Number(b.close)
                    const high = Number(b.high)
                    const low = Number(b.low)
                    const up = close >= open
                    const color = up ? '#cf1322' : '#389e0d'
                    const top = y(Math.max(open, close))
                    const bottom = y(Math.min(open, close))
                    return (
                        <g key={b.day}>
                            <line x1={x(i)} x2={x(i)} y1={y(high)} y2={y(low)} stroke={color} strokeWidth='1'/>
                            <rect x={x(i) - bodyW / 2} y={top} width={bodyW}
                                  height={Math.max(1, bottom - top)} fill={color}/>
                        </g>
                    )
                })}

                <path d={maPath(ma40)} fill='none' stroke='#fa8c16' strokeWidth='1.4'/>
                <path d={maPath(ma60)} fill='none' stroke='#2f54eb' strokeWidth='1.4'/>

                {entryIdx >= 0 ? (() => {
                    const base = Math.min(H - PAD.bottom - 30, y(Number(bars[entryIdx].low)))
                    return (
                        <g>
                            <polygon
                                points={`${x(entryIdx)},${base + 8} ${x(entryIdx) - 5},${base + 17} ${x(entryIdx) + 5},${base + 17}`}
                                fill='#1677ff'/>
                            <text x={x(entryIdx)} y={base + 30} fontSize='10'
                                  fill='#1677ff' textAnchor='middle'>买</text>
                        </g>
                    )
                })() : null}
                {exitIdx >= 0 ? (() => {
                    const base = Math.max(PAD.top + 30, y(Number(bars[exitIdx].high)))
                    return (
                        <g>
                            <polygon
                                points={`${x(exitIdx)},${base - 8} ${x(exitIdx) - 5},${base - 17} ${x(exitIdx) + 5},${base - 17}`}
                                fill={exitReason === '止损' ? '#cf1322' : '#fa8c16'}/>
                            <text x={x(exitIdx)} y={base - 22} fontSize='10'
                                  fill={exitReason === '止损' ? '#cf1322' : '#d46b08'} textAnchor='middle'>卖</text>
                        </g>
                    )
                })() : null}

                {bars.map((b, i) => (i % labelEvery === 0 ? (
                    <text key={b.day} x={x(i)} y={H - 6} fontSize='10' fill='#8c8c8c' textAnchor='middle'>
                        {b.day?.slice(5)}
                    </text>
                ) : null))}
            </svg>
        </div>
    )
}

/** 表格单元格迷你走势：收盘线 + MA40 + 起涨/止损参考线。 */
export function Sparkline({points, startPrice, prevLow, signalDate}) {
    const list = (points || []).filter((p) => p && p.close != null)
    if (list.length < 2) return <span className='st-sub'>—</span>

    const w = 140
    const h = 40
    const values = []
    list.forEach((p) => {
        values.push(Number(p.close))
        if (p.ma40 != null) values.push(Number(p.ma40))
    })
    if (startPrice) values.push(Number(startPrice))
    if (prevLow) values.push(Number(prevLow))
    if (startPrice) values.push(Number(startPrice) * 1.32)
    const min = Math.min(...values)
    const max = Math.max(...values)
    const pad = (max - min) * 0.08 || 0.05
    const lo = min - pad
    const hi = max + pad
    const x = (i) => (i + 0.5) / list.length * w
    const y = (v) => h - (Number(v) - lo) / (hi - lo) * h

    const path = (key) => list.reduce((d, p, i) => {
        if (p[key] == null) return d
        return `${d}${d ? 'L' : 'M'}${x(i).toFixed(1)},${y(p[key]).toFixed(1)}`
    }, '')

    const signalIdx = signalDate ? list.findIndex((p) => p.day === signalDate) : -1
    let entryIdx = -1
    if (signalIdx >= 0 && startPrice) {
        for (let i = signalIdx + 1; i <= Math.min(list.length - 1, signalIdx + 7); i++) {
            if (Number(list[i].close) <= Number(startPrice)) {
                entryIdx = i
                break
            }
        }
    }
    const rising = Number(list[list.length - 1].close) >= Number(list[0].close)
    const lineColor = rising ? '#cf1322' : '#389e0d'

    return (
        <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} className='st-spark'
             role='img' aria-label='迷你走势'>
            {startPrice ? <line x1='0' x2={w} y1={y(startPrice)} y2={y(startPrice)}
                                stroke='#91caff' strokeDasharray='3 3' strokeWidth='0.8'/> : null}
            {prevLow ? <line x1='0' x2={w} y1={y(prevLow)} y2={y(prevLow)}
                            stroke='#ffa39e' strokeDasharray='3 3' strokeWidth='0.8'/> : null}
            {startPrice ? <line x1='0' x2={w} y1={y(Number(startPrice) * 1.32)} y2={y(Number(startPrice) * 1.32)}
                                stroke='#b7eb8f' strokeDasharray='3 3' strokeWidth='0.8'/> : null}
            <path d={path('ma40')} fill='none' stroke='#fa8c16' strokeWidth='1'/>
            <path d={path('close')} fill='none' stroke={lineColor} strokeWidth='1.3'/>
            {entryIdx >= 0 ? (
                <circle cx={x(entryIdx)} cy={y(list[entryIdx].close)} r='2.2' fill='#1677ff'/>
            ) : null}
        </svg>
    )
}
