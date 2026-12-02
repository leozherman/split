// "Points" panel: lists every coordinate point in the drawing's model space.
// The viewer frees its parsed entities after rendering, so we parse the file
// again with the SDK's DxfParser the first time the panel opens.
import { DxfParser, THREE } from '@x-viewer/core'
import { boxOf, csvPoint, nearBox, parseSurveyCsv, shouldSwap } from './points/csv.js'

const HIT_PX = 10 // how close (in screen pixels) the mouse must be to a cross
const MAX_ROWS = 2000 // rendering more rows makes the panel sluggish; CSV has all

// Entity type -> list of [label, point] pairs.
function entityPoints(e) {
  switch (e.type) {
    case 'POINT': return [['position', e.position]]
    case 'LINE': return [['start', e.vertices?.[0]], ['end', e.vertices?.[1]]]
    case 'LWPOLYLINE':
    case 'POLYLINE':
    case 'POLYLINE2D':
    case 'POLYLINE3D': return (e.vertices ?? []).map((v, i) => [`vertex ${i + 1}`, v])
    case 'CIRCLE':
    case 'ARC':
    case 'ELLIPSE': return [['center', e.center]]
    case 'INSERT': return [[`insert ${e.block ?? ''}`.trim(), e.position]]
    case 'SPLINE': return (e.fitPoints?.length ? e.fitPoints : e.controlPoints ?? []).map((v, i) => [`point ${i + 1}`, v])
    default: return []
  }
}

export function extractPoints(dxf) {
  const points = []
  for (const e of dxf?.entities ?? []) {
    if (e.inPaperSpace) continue // paper-space coordinates are sheet coordinates, not plot coordinates
    for (const [role, p] of entityPoints(e)) {
      if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) continue
      points.push({ x: p.x, y: p.y, z: p.z ?? 0, type: e.type, role, layer: e.layer ?? '', handle: e.handle })
    }
  }
  return points
}

// Size of the drawing ignoring stray far-away entities (2nd-98th percentile),
// so "zoom to point" frames a sensible area.
function robustSize(points) {
  if (!points.length) return 0
  const span = (vals) => {
    vals.sort((a, b) => a - b)
    return vals[Math.floor(vals.length * 0.98)] - vals[Math.floor(vals.length * 0.02)]
  }
  return Math.max(span(points.map((p) => p.x)), span(points.map((p) => p.y))) || 1
}

const fmt = (n) => (Math.abs(n) < 5e-5 ? 0 : n).toFixed(4)
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])

export class PointsPanel {
  constructor({ getFile, getViewer, onClose }) {
    this.getFile = getFile
    this.getViewer = getViewer
    this.onClose = onClose
    this.points = null
    this.fileKey = null
    this.el = document.createElement('div')
    this.el.className = 'points-panel'
    this.el.hidden = true
    this.el.innerHTML = `
      <div class="pp-head"><span class="pp-title">Points</span><button class="pp-x" title="Close">×</button></div>
      <div class="pp-tools">
        <input class="pp-search" type="search" placeholder="Search…" />
        <select class="pp-type"></select>
        <select class="pp-layer" title="Layer"></select>
        <label title="Show each coordinate once, even if several entities share it"><input class="pp-unique" type="checkbox" checked /> Unique</label>
        <button class="pp-csv" title="Download the filtered list as CSV">CSV</button>
      </div>
      <div class="pp-note" hidden></div>
      <div class="pp-row"><div class="pp-info"></div>
        <span class="pp-actions"><button class="pp-import secondary" title="Add points from a CSV file (Nr,Code,X,Y) as a new layer">Import CSV</button>
        <input class="pp-file" type="file" accept=".csv,.txt,text/csv" hidden />
        <button class="pp-remove secondary" hidden title="Remove this imported layer">Remove layer</button>
        <button class="pp-showall secondary" hidden title="Mark every point of this layer on the drawing, without zooming">Show all layer points</button></span></div>
      <div class="pp-body"><table><thead><tr><th>#</th><th>X</th><th>Y</th><th>Z</th><th>Type</th><th>Layer</th></tr></thead><tbody></tbody></table></div>`
    document.body.append(this.el)
    const q = (s) => this.el.querySelector(s)
    q('.pp-x').onclick = () => this.onClose()
    q('.pp-search').oninput = () => this.render()
    q('.pp-type').onchange = () => this.render()
    q('.pp-layer').onchange = () => this.render()
    q('.pp-unique').onchange = () => this.render()
    q('.pp-csv').onclick = () => this.downloadCsv()
    q('.pp-import').onclick = () => (this.points ? q('.pp-file').click() : this.note('Open a drawing and wait for its points to load first.', true))
    q('.pp-file').onchange = async (e) => {
      const f = e.target.files[0]
      e.target.value = '' // allow importing the same file again
      if (f) this.importCsv(f.name, await f.text())
    }
    q('.pp-remove').onclick = () => this.removeImported(q('.pp-layer').value)
    q('.pp-showall').onclick = () => { this.showAll = !this.showAll; this.render() }
    q('tbody').onclick = (e) => {
      const row = e.target.closest('tr[data-i]')
      if (row) this.zoomTo(this.visible[row.dataset.i], row)
    }

    // Hover / click on the red layer crosses in the drawing.
    this.tip = document.createElement('div')
    this.tip.className = 'pp-tip'
    this.tip.hidden = true
    document.body.append(this.tip)
    let down = null
    let frame = 0
    addEventListener('mousemove', (e) => {
      if (!this.layerMarkers) return
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => this.onHover(e))
    })
    addEventListener('pointerdown', (e) => { down = [e.clientX, e.clientY] }, true)
    addEventListener('click', (e) => {
      const moved = down && Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 4 // a pan, not a click
      if (!moved && this.layerMarkers) this.onCanvasClick(e)
    })
  }

  // Nearest layer cross within HIT_PX of the mouse, or null.
  pick(e) {
    const viewer = this.getViewer()
    // The SDK lays a CSS2D <div> over the WebGL canvas, so either can be the target.
    // Anything else (toolbar, panels, layout bar) is not a drawing hit.
    const t = e.target
    const onDrawing = t?.closest?.('#viewer') && (t.tagName === 'CANVAS' || t.classList.contains('css2d-renderer'))
    const canvas = onDrawing && document.querySelector('#viewer canvas')
    if (!viewer?.camera || !canvas) return null
    const rect = canvas.getBoundingClientRect()
    const v = new THREE.Vector3()
    let best = null
    let bestD = HIT_PX
    for (const p of this.markerPoints ?? []) {
      v.set(p.x, p.y, 0).project(viewer.camera)
      const d = Math.hypot(rect.left + ((v.x + 1) / 2) * rect.width - e.clientX, rect.top + ((1 - v.y) / 2) * rect.height - e.clientY)
      if (d < bestD) { bestD = d; best = p }
    }
    return best
  }

  onHover(e) {
    const p = this.pick(e)
    if (e.target?.style && (p || this.hovered)) e.target.style.cursor = p ? 'pointer' : ''
    if (p !== this.hovered) {
      this.hovered = p
      this.setHighlight('hoverMarker', p)
    }
    this.tip.hidden = !p
    if (p) {
      this.tip.textContent = `X ${fmt(p.x)}   Y ${fmt(p.y)}`
      this.tip.style.left = `${e.clientX + 14}px`
      this.tip.style.top = `${e.clientY + 14}px`
    }
  }

  // Clicking a cross selects its row in the list (no zoom).
  onCanvasClick(e) {
    const p = this.pick(e)
    if (!p) return
    this.setHighlight('pickMarker', p)
    this.el.querySelector('tr.sel')?.classList.remove('sel')
    const i = this.visible.indexOf(p)
    const row = i >= 0 && this.el.querySelector(`tr[data-i="${i}"]`)
    if (row) {
      row.classList.add('sel')
      row.scrollIntoView({ block: 'center', behavior: 'smooth' })
    } else {
      this.el.querySelector('.pp-info').textContent =
        `Point X ${fmt(p.x)}, Y ${fmt(p.y)} is beyond the first ${MAX_ROWS.toLocaleString()} rows — narrow the filter to see it.`
    }
  }

  // Yellow square around a point (hover = thin, picked = the same, kept until next pick).
  setHighlight(key, p) {
    const viewer = this.getViewer()
    if (this[key]) { this[key].removeFromParent(); this[key].geometry.dispose(); this[key] = null }
    if (p && viewer?.scene) {
      const m = ((this.zoomRadius || 1) / 4) * 1.4
      const geom = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(p.x - m, p.y - m, 0), new THREE.Vector3(p.x + m, p.y - m, 0),
        new THREE.Vector3(p.x + m, p.y + m, 0), new THREE.Vector3(p.x - m, p.y + m, 0),
      ])
      this[key] = new THREE.LineLoop(geom, new THREE.LineBasicMaterial({ color: 0xffd400, depthTest: false }))
      this[key].renderOrder = 1e6 + 1
      viewer.scene.add(this[key])
    }
    viewer?.enableRender?.()
  }

  async show() {
    this.el.hidden = false
    const file = this.getFile()
    if (!file) return this.setInfo('Open a drawing first.')
    if (this.fileKey === file) return this.render()
    this.fileKey = file
    this.points = null
    this.showAll = false
    this.setInfo('Reading points…')
    try {
      const dxf = await new DxfParser().parseAsync(file.data.slice(0))
      if (this.fileKey !== file) return // another file was opened meanwhile
      this.points = extractPoints(dxf)
      this.zoomRadius = robustSize(this.points) / 30
      this.imported = this.loadImported()
      for (const { layer, points } of this.imported) this.points.push(...points.map((r) => csvPoint(r, layer)))
      this.note(null)
      this.fillFilters()
      this.el.querySelector('.pp-title').textContent = `Points — ${file.name}`
      this.render()
    } catch (err) {
      console.error(err)
      if (this.fileKey === file) this.setInfo(`Could not read points: ${err?.message ?? err}`)
    }
  }

  // Layer and type dropdowns, keeping the current choice when it still exists.
  fillFilters(selectLayer) {
    const layerSel = this.el.querySelector('.pp-layer'), typeSel = this.el.querySelector('.pp-type')
    const keepLayer = selectLayer ?? (layerSel.selectedIndex > 0 ? layerSel.value : null), keepType = typeSel.value
    const imported = new Set(this.imported.map((l) => l.layer))
    const layers = [...new Set(this.points.map((p) => p.layer))].sort((a, b) => a.localeCompare(b))
    layerSel.innerHTML = `<option value="">All layers</option>` + layers.map((l) =>
      `<option value="${esc(l)}">${esc(l || '(no layer)')}${imported.has(l) ? ' (imported)' : ''}</option>`).join('')
    if (keepLayer !== null && layers.includes(keepLayer)) layerSel.value = keepLayer
    const types = [...new Set(this.points.map((p) => p.type))].sort()
    typeSel.innerHTML = `<option value="">All types</option>` + types.map((t) => `<option>${esc(t)}</option>`).join('')
    typeSel.value = types.includes(keepType) ? keepType : ''
  }

  note(text, isError = false) {
    const n = this.el.querySelector('.pp-note')
    n.hidden = !text
    n.textContent = text ?? ''
    n.classList.toggle('error', isError)
  }

  // ---------- CSV import ----------

  importKey() { return `points-import:${this.fileKey.name}:${this.fileKey.data.byteLength}` }

  loadImported() {
    try { return JSON.parse(localStorage.getItem(this.importKey()) ?? '[]') } catch { return [] }
  }

  saveImported() {
    try { localStorage.setItem(this.importKey(), JSON.stringify(this.imported)) } catch (err) {
      this.note(`Imported, but could not save for next time (browser storage full?): ${err.message}`, true)
    }
  }

  importCsv(fileName, text) {
    const { rows, skipped, error } = parseSurveyCsv(text)
    if (error) return this.note(error, true)
    if (!rows.length) return this.note(`No points found in ${fileName}.`, true)

    // Survey files often use X = north, Y = east, the reverse of CAD drawings.
    // Use whichever reading puts the points on the drawing.
    const drawing = this.points.filter((p) => p.type !== 'CSV')
    const swap = shouldSwap(rows, drawing)
    const placed = rows.map((r) => (swap ? { ...r, x: r.y, y: r.x } : r))

    const base = `CSV ${fileName.replace(/\.\w+$/, '')}`
    const names = new Set(this.points.map((p) => p.layer))
    let layer = base
    for (let n = 2; names.has(layer); n++) layer = `${base} (${n})`

    const stored = placed.map((r) => [r.x, r.y, r.z, r.nr, r.code])
    this.imported.push({ layer, points: stored })
    this.points.push(...stored.map((r) => csvPoint(r, layer)))
    this.saveImported()

    this.fillFilters(layer)
    this.el.querySelector('.pp-search').value = ''
    this.showAll = true
    this.render()
    this.zoomToPoints([...placed, ...(drawing.length ? [{ x: boxOf(drawing).minX, y: boxOf(drawing).minY }, { x: boxOf(drawing).maxX, y: boxOf(drawing).maxY }] : [])])
    const outside = drawing.length ? placed.filter((p) => !nearBox(p, boxOf(drawing))).length : 0
    this.note(`Imported ${placed.length} point${placed.length === 1 ? '' : 's'} into layer "${layer}".` +
      (swap ? ' X and Y were swapped (the file uses X = north, Y = east) so the points line up with the drawing.' : '') +
      (skipped ? ` Skipped ${skipped} line${skipped === 1 ? '' : 's'} without valid coordinates.` : '') +
      (outside ? ` ${outside} point${outside === 1 ? ' is' : 's are'} far outside the drawing.` : ''), outside > 0)
  }

  removeImported(layer) {
    if (!this.imported.some((l) => l.layer === layer)) return
    this.imported = this.imported.filter((l) => l.layer !== layer)
    this.points = this.points.filter((p) => p.layer !== layer)
    this.saveImported()
    this.showAll = false
    this.fillFilters('')
    this.el.querySelector('.pp-layer').selectedIndex = 0
    this.render()
    this.note(`Removed layer "${layer}".`)
  }

  zoomToPoints(pts) {
    const viewer = this.getViewer()
    if (!viewer || !pts.length) return
    const b = boxOf(pts), pad = Math.max(b.maxX - b.minX, b.maxY - b.minY, this.zoomRadius || 1) * 0.3
    viewer.zoomToBBox(new THREE.Box3(new THREE.Vector3(b.minX - pad, b.minY - pad, -1), new THREE.Vector3(b.maxX + pad, b.maxY + pad, 1)))
    viewer.enableRender?.()
  }

  hide() {
    this.el.hidden = true
    this.showAll = false
    this.marker?.removeFromParent()
    this.setLayerMarkers(null)
  }
  destroy() { this.el.remove() }
  setInfo(text) { this.el.querySelector('.pp-info').textContent = text; this.el.querySelector('tbody').replaceChildren() }

  filtered() {
    const term = this.el.querySelector('.pp-search').value.trim().toLowerCase()
    const type = this.el.querySelector('.pp-type').value
    const layerSel = this.el.querySelector('.pp-layer')
    const layer = layerSel.selectedIndex > 0 ? layerSel.value : null
    const unique = this.el.querySelector('.pp-unique').checked
    const seen = new Map()
    const out = []
    for (const p of this.points ?? []) {
      if (type && p.type !== type) continue
      if (layer !== null && p.layer !== layer) continue
      if (term && !`${p.type} ${p.role} ${p.layer} ${fmt(p.x)} ${fmt(p.y)}`.toLowerCase().includes(term)) continue
      if (unique) {
        const key = `${fmt(p.x)},${fmt(p.y)},${fmt(p.z)}`
        const first = seen.get(key)
        if (first) { first.shared++; continue }
        const row = { ...p, shared: 1 }
        seen.set(key, row)
        out.push(row)
      } else out.push({ ...p, shared: 1 })
    }
    return out
  }

  render() {
    if (!this.points) return
    const rows = (this.all = this.filtered())
    this.visible = rows.slice(0, MAX_ROWS)
    this.el.querySelector('.pp-info').textContent = rows.length > MAX_ROWS
      ? `${rows.length.toLocaleString()} points — showing first ${MAX_ROWS.toLocaleString()} (filter or use CSV for all). Click a row to zoom.`
      : `${rows.length.toLocaleString()} points. Click a row to zoom.`
    this.el.querySelector('tbody').innerHTML = this.visible.map((p, i) =>
      `<tr data-i="${i}"><td>${i + 1}</td><td>${fmt(p.x)}</td><td>${fmt(p.y)}</td><td>${fmt(p.z)}</td>` +
      `<td title="${esc(p.role)}">${esc(p.type)}${p.code ? ` ${esc(p.code)}` : ''}${p.shared > 1 ? ` <small>×${p.shared}</small>` : ''}</td><td>${esc(p.layer)}</td></tr>`).join('')

    // "Show all layer points" is offered only while a single layer is selected.
    // The markers follow the current filters (type, search) and cover every
    // matching point, not just the rows rendered in the table.
    const layerSelected = this.el.querySelector('.pp-layer').selectedIndex > 0
    if (!layerSelected) this.showAll = false
    const btn = this.el.querySelector('.pp-showall')
    btn.hidden = !layerSelected
    this.el.querySelector('.pp-remove').hidden = !(layerSelected && this.imported?.some((l) => l.layer === this.el.querySelector('.pp-layer').value))
    btn.textContent = this.showAll ? 'Hide layer points' : 'Show all layer points'
    btn.classList.toggle('on', this.showAll)
    this.setLayerMarkers(this.showAll ? rows : null)
  }

  // Red crosses, same size as the zoom-to-point marker, in one draw call.
  crosses(points) {
    const m = (this.zoomRadius || 1) / 4
    const pos = new Float32Array(points.length * 12)
    points.forEach((p, i) => {
      pos.set([p.x - m, p.y, 0, p.x + m, p.y, 0, p.x, p.y - m, 0, p.x, p.y + m, 0], i * 12)
    })
    const geom = new THREE.BufferGeometry()
    geom.setAttribute('position', new THREE.BufferAttribute(pos, 3))
    const obj = new THREE.LineSegments(geom, new THREE.LineBasicMaterial({ color: 0xff3030, depthTest: false }))
    obj.renderOrder = 1e6
    return obj
  }

  setLayerMarkers(points) {
    const viewer = this.getViewer()
    this.markerPoints = points?.length ? points : null
    // The point set changed (filter, layer, toggle): drop stale highlights.
    this.hovered = null
    this.tip.hidden = true
    this.setHighlight('hoverMarker', null)
    this.setHighlight('pickMarker', null)
    if (this.layerMarkers) {
      this.layerMarkers.removeFromParent()
      this.layerMarkers.geometry.dispose()
      this.layerMarkers = null
    }
    if (points?.length && viewer?.scene) {
      this.layerMarkers = this.crosses(points)
      viewer.scene.add(this.layerMarkers)
    }
    viewer?.enableRender?.()
  }

  // Zoom the view to a point and drop a red cross marker on it.
  zoomTo(p, row) {
    const viewer = this.getViewer()
    if (!viewer || !p) return
    this.el.querySelector('tr.sel')?.classList.remove('sel')
    row.classList.add('sel')
    const r = this.zoomRadius || 1
    viewer.zoomToBBox(new THREE.Box3(new THREE.Vector3(p.x - r, p.y - r, -1), new THREE.Vector3(p.x + r, p.y + r, 1)))
    this.marker?.removeFromParent()
    this.marker = this.crosses([p])
    viewer.scene?.add(this.marker)
    viewer.enableRender?.()
  }

  downloadCsv() {
    if (!this.all) return
    const cell = (v) => (/[",\n]/.test(v) ? `"${String(v).replace(/"/g, '""')}"` : v)
    const lines = ['x,y,z,type,role,layer,handle,shared_by']
    for (const p of this.all) lines.push([p.x, p.y, p.z, p.type, p.role, p.layer, p.handle, p.shared].map(cell).join(','))
    const a = document.createElement('a')
    a.href = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/csv' }))
    a.download = `${this.fileKey?.name?.replace(/\.\w+$/, '') ?? 'drawing'}-points.csv`
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 1000)
  }
}
