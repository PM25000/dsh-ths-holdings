import { writeFile } from 'node:fs/promises'

const packageName = 'dsh-ths-holdings'
const firstPublished = '2026-08-15'
const api = 'https://api.npmjs.org/downloads'
const dayMs = 86_400_000

const isoDay = timestamp => new Date(timestamp).toISOString().slice(0, 10)

async function fetchDownloads(path) {
  const response = await fetch(`${api}/${path}/${packageName}`, {
    signal: AbortSignal.timeout(30_000),
  })
  if (!response.ok) throw new Error(`npm downloads API returned ${response.status} for ${path}`)
  return response.json()
}

const { end: lastDay } = await fetchDownloads('point/last-day')
const start = Date.parse(firstPublished)
const end = Date.parse(lastDay)
if (!Number.isFinite(end) || end < start) throw new Error('Invalid end date from npm')

// Fetch up to one year at a time to stay within npm's range limit.
const points = [{ day: isoDay(start - dayMs), total: 0 }]
let total = 0
for (let from = start; from <= end; from += 365 * dayMs) {
  const to = Math.min(from + 364 * dayMs, end)
  const { downloads } = await fetchDownloads(`range/${isoDay(from)}:${isoDay(to)}`)
  if (downloads?.length !== (to - from) / dayMs + 1) {
    throw new Error(`Incomplete npm download data for ${isoDay(from)} to ${isoDay(to)}`)
  }
  for (const [index, { day, downloads: count }] of downloads.entries()) {
    if (day !== isoDay(from + index * dayMs) || !Number.isSafeInteger(count) || count < 0) {
      throw new Error(`Invalid npm download data for ${day}`)
    }
    total += count
    points.push({ day, total })
  }
}

const left = 84
const right = 816
const top = 104
const bottom = 322
const steps = 4
const magnitude = 10 ** Math.floor(Math.log10(Math.max(total / steps, 1)))
const tick = Math.ceil(total / steps / magnitude) * magnitude || 1
const ceiling = tick * steps
const number = new Intl.NumberFormat('en-US')
const x = index => left + index / (points.length - 1) * (right - left)
const y = value => bottom - value / ceiling * (bottom - top)
const line = points.map(({ total }, index) => (
  `${index === 0 ? 'M' : 'L'}${x(index).toFixed(2)} ${y(total).toFixed(2)}`
)).join(' ')
const grid = Array.from({ length: steps + 1 }, (_, index) => {
  const value = index * tick
  const row = y(value)
  return `<path class="grid" d="M${left} ${row}H${right}"/><text class="label" x="${left - 12}" y="${row + 4}" text-anchor="end">${number.format(value)}</text>`
}).join('\n  ')
const dateTicks = Math.min(steps, points.length - 2)
const dates = Array.from({ length: dateTicks + 1 }, (_, index) => {
  const point = 1 + Math.round(index * (points.length - 2) / Math.max(dateTicks, 1))
  const day = points[point].day
  const anchor = index === dateTicks ? 'end' : index === 0 ? 'start' : 'middle'
  return `<text class="label" x="${x(point).toFixed(2)}" y="350" text-anchor="${anchor}">${day}</text>`
}).join('\n  ')

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="840" height="398" viewBox="0 0 840 398" role="img" aria-labelledby="title description">
  <title id="title">Cumulative npm downloads for ${packageName}</title>
  <desc id="description">${number.format(total)} downloads from ${firstPublished} through ${lastDay}.</desc>
  <style>
    text { font-family: system-ui, sans-serif; fill: #24292f; }
    .label { fill: #57606a; font-size: 13px; }
    .frame { fill: #ffffff; stroke: #d0d7de; }
    .grid { stroke: #d8dee4; }
    .area { fill: #0969da; opacity: 0.12; }
    .line { fill: none; stroke: #0969da; stroke-width: 3; stroke-linecap: round; stroke-linejoin: round; }
    .endpoint { fill: #0969da; }
    @media (prefers-color-scheme: dark) {
      text { fill: #e6edf3; }
      .label { fill: #adbac7; }
      .frame { fill: #0d1117; stroke: #30363d; }
      .grid { stroke: #30363d; }
      .area, .endpoint { fill: #58a6ff; }
      .line { stroke: #58a6ff; }
    }
  </style>
  <rect class="frame" x="0.5" y="0.5" width="839" height="397" rx="10"/>
  <text x="24" y="38" font-size="22" font-weight="650">Cumulative npm downloads</text>
  <text class="label" x="24" y="64">${packageName}</text>
  <text x="816" y="38" font-size="22" font-weight="650" text-anchor="end">${number.format(total)}</text>
  <text class="label" x="816" y="64" text-anchor="end">As of ${lastDay} (UTC)</text>
  ${grid}
  <path class="area" d="${line}L${right} ${bottom}H${left}Z"/>
  <path class="line" d="${line}"/>
  <circle class="endpoint" cx="${right}" cy="${y(total).toFixed(2)}" r="4.5"/>
  ${dates}
  <text class="label" x="24" y="376">Source: npm download counts API</text>
</svg>
`

await writeFile(new URL('../../assets/npm-download-history.svg', import.meta.url), svg)
console.log(`${packageName}: ${number.format(total)} downloads through ${lastDay}`)
