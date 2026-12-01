// "Points" panel: lists every coordinate point in the drawing's model space.
// The viewer frees its parsed entities after rendering, so we parse the file
// again with the SDK's DxfParser the first time the panel opens.
import { DxfParser, THREE } from '@x-viewer/core'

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
      <div class="pp-row"><div class="pp-info"></div>
        <button class="pp-showall secondary" hidden title="Mark every point of this layer on the drawing, without zooming">Show all layer points</button></div>
      <div class="pp-body"><table><thead><tr><th>#</th><th>X</th><th>Y</th><th>Z</th><th>Type</th><th>Layer</th></tr></thead><tbody></tbody></table></div>`
    document.body.append(this.el)
    const q = (s) => this.el.querySelector(s)
    q('.pp-x').onclick = () => this.onClose()
    q('.pp-search').oninput = () => this.render()
    q('.pp-type').onchange = () => this.render()
    q('.pp-layer').onchange = () => this.render()
    q('.pp-unique').onchange = () => this.render()
    q('.pp-csv').onclick = () => this.downloadCsv()
    q('.pp-showall').onclick = () => { this.showAll = !this.showAll; this.render() }
    q('tbody').onclick = (e) => {
      const row = e.target.closest('tr[data-i]')
      if (row) this.zoomTo(this.visible[row.dataset.i], row)
    }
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
      const layers = [...new Set(this.points.map((p) => p.layer))].sort((a, b) => a.localeCompare(b))
      this.el.querySelector('.pp-layer').innerHTML = `<option value="">All layers</option>` +
        layers.map((l) => `<option value="${esc(l)}">${esc(l || '(no layer)')}</option>`).join('')
      const types = [...new Set(this.points.map((p) => p.type))].sort()
      this.el.querySelector('.pp-type').innerHTML =
        `<option value="">All types</option>` + types.map((t) => `<option>${esc(t)}</option>`).join('')
      this.el.querySelector('.pp-title').textContent = `Points — ${file.name}`
      this.render()
    } catch (err) {
      console.error(err)
      if (this.fileKey === file) this.setInfo(`Could not read points: ${err?.message ?? err}`)
    }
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
      `<td title="${esc(p.role)}">${esc(p.type)}${p.shared > 1 ? ` <small>×${p.shared}</small>` : ''}</td><td>${esc(p.layer)}</td></tr>`).join('')

    // "Show all layer points" is offered only while a single layer is selected.
    // The markers follow the current filters (type, search) and cover every
    // matching point, not just the rows rendered in the table.
    const layerSelected = this.el.querySelector('.pp-layer').selectedIndex > 0
    if (!layerSelected) this.showAll = false
    const btn = this.el.querySelector('.pp-showall')
    btn.hidden = !layerSelected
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
