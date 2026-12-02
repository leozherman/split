// CSV import helpers for the Points panel (no viewer dependencies, so they can be unit tested).

const COLS = { nr: /^(nr|no|n|num|number|id|pt|point|name|#)$/, code: /^(code|kodas|kod|desc|description)$/, x: /^x$/, y: /^y$/, z: /^(z|h|height|elev|elevation)$/ }

// Parses "Nr,Code,X,Y" style text (comma, semicolon or tab separated; header optional).
export function parseSurveyCsv(text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).filter((l) => l.trim())
  if (!lines.length) return { rows: [], skipped: 0 }
  const first = lines[0]
  const sep = first.includes('\t') ? '\t' : first.split(';').length > first.split(',').length ? ';' : ','
  const split = (l) => l.split(sep).map((c) => c.trim().replace(/^"(.*)"$/, '$1'))
  const num = (v) => (v == null || v === '' ? NaN : Number(sep === ';' ? v.replace(',', '.') : v))
  const head = split(first).map((h) => h.toLowerCase())
  const hasHeader = head.some((h) => COLS.x.test(h)) && head.some((h) => COLS.y.test(h))
  const col = (k, fallback) => { const i = head.findIndex((h) => COLS[k].test(h)); return hasHeader ? i : fallback }
  const ix = col('x', 2), iy = col('y', 3), inr = col('nr', 0), icode = col('code', 1), iz = col('z', 4)
  if (!hasHeader && split(first).length < 4) return { error: 'Expected columns Nr,Code,X,Y (the first line can be a header).' }
  const rows = []
  let skipped = 0
  for (const line of hasHeader ? lines.slice(1) : lines) {
    const c = split(line)
    const x = num(c[ix]), y = num(c[iy]), z = iz >= 0 ? num(c[iz]) : NaN
    if (!Number.isFinite(x) || !Number.isFinite(y)) { skipped++; continue }
    rows.push({ nr: inr >= 0 ? c[inr] ?? '' : String(rows.length + 1), code: icode >= 0 ? c[icode] ?? '' : '', x, y, z: Number.isFinite(z) ? z : 0 })
  }
  return { rows, skipped }
}

export function boxOf(pts) {
  const b = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity }
  for (const p of pts) { b.minX = Math.min(b.minX, p.x); b.maxX = Math.max(b.maxX, p.x); b.minY = Math.min(b.minY, p.y); b.maxY = Math.max(b.maxY, p.y) }
  return b
}

// Within the box, grown by half its size on every side.
export function nearBox(p, b) {
  const mx = (b.maxX - b.minX) / 2 || 1, my = (b.maxY - b.minY) / 2 || 1
  return p.x >= b.minX - mx && p.x <= b.maxX + mx && p.y >= b.minY - my && p.y <= b.maxY + my
}

// True if reading the file's X as north and Y as east fits the drawing better.
export function shouldSwap(rows, drawing) {
  if (!drawing.length) return false
  const b = boxOf(drawing), cx = (b.minX + b.maxX) / 2, cy = (b.minY + b.maxY) / 2
  const score = (sw) => rows.filter((r) => nearBox(sw ? { x: r.y, y: r.x } : r, b)).length
  const a = score(false), s = score(true)
  if (a !== s) return s > a
  const dist = (sw) => rows.reduce((d, r) => d + Math.hypot((sw ? r.y : r.x) - cx, (sw ? r.x : r.y) - cy), 0)
  return dist(true) < dist(false)
}

export function csvPoint([x, y, z, nr, code], layer) {
  return { x, y, z, type: 'CSV', role: `Nr ${nr}${code ? `, code ${code}` : ''}`, layer, handle: nr, nr, code }
}

