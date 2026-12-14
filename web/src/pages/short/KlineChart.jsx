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
    const values = []
    bars.forEach(b => {
        values.push(Number(b.high), Number(b.low))
    })
    if (startPrice) values.push(Number(startPrice))
    if (prevLow) values.push(Number(prevLow))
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
                    </g>
                ) : null}
                {prevLow ? (
                    <g>
                        <line x1={PAD.left} x2={W - PAD.right} y1={y(Number(prevLow))} y2={y(Number(prevLow))}
                              stroke='#cf1322' strokeDasharray='4 4' strokeWidth='1'/>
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

                {bars.map((b, i) => (i % labelEvery === 0 ? (
                    <text key={b.day} x={x(i)} y={H - 6} fontSize='10' fill='#8c8c8c' textAnchor='middle'>
                        {b.day?.slice(5)}
                    </text>
                ) : null))}
            </svg>
        </div>
    )
}
