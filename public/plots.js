// "Plots" panel: lists the plots (closed polylines) in the drawing and lets the
// user select them on the list or on the map.
import { DxfParser, THREE } from '@x-viewer/core'
import { area } from './plots/geom.js'

const HIT_PX = 10 // how close (in screen pixels) the mouse must be to a point
const UNIT_TO_M = { 1: 0.0254, 2: 0.3048, 4: 0.001, 5: 0.01, 6: 1 } // $INSUNITS -> metres
const ORANGE = 0xff8c00
const RED = 0xff3030
const TOP = 1e6 // renderOrder that draws overlays above the drawing

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])
const num = (n, d = 2) => n.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })

// Closed 2D polylines in model space -> [{ layer, handle, vertices: [{x, y}] }].
// Arc segments (bulges) are treated as straight edges.
export function extractPlots(dxf) {
  const plots = []
  for (const e of dxf?.entities ?? []) {
    if (e.inPaperSpace || !['LWPOLYLINE', 'POLYLINE', 'POLYLINE2D'].includes(e.type)) continue
    if (e.isPolyfaceMesh || e.is3dPolygonMesh) continue
    let vs = (e.vertices ?? []).filter((v) => Number.isFinite(v?.x) && Number.isFinite(v?.y)).map((v) => ({ x: v.x, y: v.y }))
    vs = vs.filter((v, i) => i === 0 || v.x !== vs[i - 1].x || v.y !== vs[i - 1].y) // drop repeated vertices
    const closedByPoint = vs.length > 3 && vs[0].x === vs.at(-1).x && vs[0].y === vs.at(-1).y
    if (closedByPoint) vs.pop()
    if (!(e.shape || closedByPoint) || vs.length < 3 || area(vs) === 0) continue
    plots.push({ layer: e.layer ?? '', handle: e.handle, vertices: vs })
  }
  return plots
}

export class PlotsPanel {
  constructor({ getFile, getViewer, onClose }) {
    this.getFile = getFile
    this.getViewer = getViewer
    this.onClose = onClose
    this.fileKey = null
    this.points = new Map() // id -> { id, x, y, source: 'dwg' | 'user' }
    this.plots = [] // { id, name, source, layer, pointIds }
    this.selected = new Set() // plot ids
    this.group = new THREE.Group() // everything this panel draws on the map
    this.group.renderOrder = TOP

    this.el = document.createElement('div')
    this.el.className = 'points-panel plots-panel'
    this.el.hidden = true
    this.el.innerHTML = `
      <div class="pp-head"><span class="pp-title">Plots</span><button class="pp-x" title="Close">×</button></div>
      <div class="pp-row pl-summary"><div class="pp-info"></div></div>
      <div class="pp-body"><table><thead><tr><th>#</th><th>Name</th><th>Points</th><th class="num">Area</th></tr></thead><tbody></tbody></table></div>`
    document.body.append(this.el)
    this.q = (s) => this.el.querySelector(s)
    this.q('.pp-x').onclick = () => this.onClose()
    this.q('tbody').onclick = (e) => {
      const row = e.target.closest('tr[data-id]')
      if (row) this.select(row.dataset.id, e.shiftKey)
    }

    let down = null
    addEventListener('mousedown', (e) => { down = [e.clientX, e.clientY] })
    addEventListener('click', (e) => {
      if (this.el.hidden || !this.onDrawing(e)) return
      if (down && Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 4) return // a pan, not a click
      this.onMapClick(e)
    })
  }

  // ---------- data ----------

  async show() {
    this.el.hidden = false
    const file = this.getFile()
    if (!file) return this.setInfo('Open a drawing first.')
    if (this.fileKey !== file) {
      this.fileKey = file
      this.reset()
      this.setInfo('Reading plots…')
      try {
        const dxf = await new DxfParser().parseAsync(file.data.slice(0))
        if (this.fileKey !== file) return // another file was opened meanwhile
        this.unitToM = UNIT_TO_M[dxf.header?.$INSUNITS] ?? null
        extractPlots(dxf).forEach((p, i) => this.addPlot({
          name: `DWG plot ${i + 1}`, source: 'dwg', layer: p.layer,
          pointIds: p.vertices.map((v) => this.pointAt(v.x, v.y, 'dwg').id),
        }))
        this.q('.pp-title').textContent = `Plots — ${file.name}`
      } catch (err) {
        console.error(err)
        if (this.fileKey === file) this.setInfo(`Could not read plots: ${err?.message ?? err}`)
        return
      }
    }
    this.attach()
    this.render()
  }

  hide() {
    this.el.hidden = true
    this.group.removeFromParent()
    this.getViewer()?.enableRender?.()
  }

  destroy() { this.el.remove() }

  reset() {
    this.points.clear()
    this.plots = []
    this.selected.clear()
    this.nextId = 1
    this.q('.pp-title').textContent = 'Plots'
  }

  // Existing point at exactly these coordinates, or a new one.
  pointAt(x, y, source) {
    for (const p of this.points.values()) if (p.x === x && p.y === y) return p
    const p = { id: `p${this.nextId++}`, x, y, source }
    this.points.set(p.id, p)
    return p
  }

  addPlot(plot) {
    plot.id = `plot${this.nextId++}`
    this.plots.push(plot)
    return plot
  }

  plot(id) { return this.plots.find((p) => p.id === id) }
  verts(plot) { return plot.pointIds.map((id) => this.points.get(id)) }
  areaOf(plot) { return area(this.verts(plot)) }

  fmtArea(a) {
    return this.unitToM ? `${num(a * this.unitToM ** 2)} m²` : `${num(a)} units²`
  }

  // ---------- selection ----------

  select(id, additive = false) {
    if (additive) this.selected.has(id) ? this.selected.delete(id) : this.selected.add(id)
    else this.selected = new Set(id ? [id] : [])
    this.render()
  }

  // Smallest plot containing the clicked map position.
  plotAtScreen(e) {
    const w = this.screenToWorld(e)
    if (!w) return null
    let best = null
    for (const plot of this.plots) {
      const vs = this.verts(plot)
      if (!insidePolygon(w, vs)) continue
      if (!best || area(vs) < best.a) best = { plot, a: area(vs) }
    }
    return best?.plot ?? null
  }

  onMapClick(e) {
    const plot = this.plotAtScreen(e)
    if (plot) this.select(plot.id, e.shiftKey)
    else if (!e.shiftKey) this.select(null)
  }

  // ---------- map helpers ----------

  // The SDK lays a CSS2D <div> over the WebGL canvas, so either can be the target.
  onDrawing(e) {
    const t = e.target
    return !!(t?.closest?.('#viewer') && (t.tagName === 'CANVAS' || t.classList.contains('css2d-renderer')))
  }

  canvasRect() { return document.querySelector('#viewer canvas')?.getBoundingClientRect() }

  screenToWorld(e) {
    const viewer = this.getViewer(), r = this.canvasRect()
    if (!viewer?.camera || !r) return null
    const v = new THREE.Vector3(((e.clientX - r.left) / r.width) * 2 - 1, 1 - ((e.clientY - r.top) / r.height) * 2, 0).unproject(viewer.camera)
    return { x: v.x, y: v.y }
  }

  worldToScreen(p) {
    const viewer = this.getViewer(), r = this.canvasRect()
    const v = new THREE.Vector3(p.x, p.y, 0).project(viewer.camera)
    return { x: r.left + ((v.x + 1) / 2) * r.width, y: r.top + ((1 - v.y) / 2) * r.height }
  }

  // Nearest point (from the given ids) within HIT_PX of the mouse.
  pointAtScreen(e, ids = this.points.keys()) {
    let best = null, bestD = HIT_PX
    for (const id of ids) {
      const p = this.points.get(id), s = this.worldToScreen(p)
      const d = Math.hypot(s.x - e.clientX, s.y - e.clientY)
      if (d < bestD) { bestD = d; best = p }
    }
    return best
  }

  // Marker size in drawing units: a fraction of the plots' extent.
  markerSize() {
    const box = new THREE.Box2()
    for (const p of this.points.values()) box.expandByPoint(new THREE.Vector2(p.x, p.y))
    const s = box.isEmpty() ? 1 : Math.max(box.max.x - box.min.x, box.max.y - box.min.y)
    return (s || 1) / 70
  }

  // ---------- drawing ----------

  attach() {
    const scene = this.getViewer()?.scene
    if (scene && this.group.parent !== scene) scene.add(this.group)
  }

  redraw() {
    for (const c of [...this.group.children]) { c.removeFromParent(); c.geometry?.dispose(); c.material?.dispose() }
    const m = this.markerSize()
    for (const id of this.selected) {
      const vs = this.verts(this.plot(id))
      this.add(fillMesh(vs, ORANGE, 0.35))
      this.add(outline(vs, ORANGE))
      this.add(crosses(vs, m, RED))
    }
    this.getViewer()?.enableRender?.()
  }

  add(obj) {
    obj.renderOrder = TOP
    obj.material.depthTest = false
    this.group.add(obj)
  }

  // ---------- panel ----------

  setInfo(text) {
    this.q('.pp-info').textContent = text
    this.q('tbody').replaceChildren()
  }

  render() {
    const total = [...this.selected].reduce((s, id) => s + this.areaOf(this.plot(id)), 0)
    const sel = [...this.selected].map((id) => this.plot(id))
    this.q('.pp-info').innerHTML = !this.plots.length
      ? 'No plots (closed polylines) found in this drawing.'
      : sel.length === 0 ? `${this.plots.length} plot(s). Click one in the list or on the map.`
      : sel.length === 1 ? `<b>${esc(sel[0].name)}</b> — ${sel[0].pointIds.length} points — area <b>${this.fmtArea(total)}</b>`
      : `<b>${sel.length} plots</b> selected — total area <b>${this.fmtArea(total)}</b>`
    this.q('tbody').innerHTML = this.plots.map((p, i) =>
      `<tr data-id="${p.id}" class="${this.selected.has(p.id) ? 'sel' : ''}"><td>${i + 1}</td>` +
      `<td title="${esc(p.layer)}">${esc(p.name)}</td><td>${p.pointIds.length}</td><td class="num">${this.fmtArea(this.areaOf(p))}</td></tr>`).join('')
    this.redraw()
  }
}

// Inside or on the boundary (ray casting).
function insidePolygon(p, vs) {
  let inside = false
  for (let i = 0, j = vs.length - 1; i < vs.length; j = i++) {
    const a = vs[i], b = vs[j]
    if ((a.y > p.y) !== (b.y > p.y) && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside
  }
  return inside
}

function fillMesh(vs, color, opacity) {
  const shape = new THREE.Shape(vs.map((v) => new THREE.Vector2(v.x, v.y)))
  return new THREE.Mesh(new THREE.ShapeGeometry(shape), new THREE.MeshBasicMaterial({ color, transparent: true, opacity, side: THREE.DoubleSide }))
}

function outline(vs, color) {
  const g = new THREE.BufferGeometry().setFromPoints(vs.map((v) => new THREE.Vector3(v.x, v.y, 0)))
  return new THREE.LineLoop(g, new THREE.LineBasicMaterial({ color }))
}

function crosses(vs, m, color) {
  const pos = new Float32Array(vs.length * 12)
  vs.forEach((p, i) => pos.set([p.x - m, p.y, 0, p.x + m, p.y, 0, p.x, p.y - m, 0, p.x, p.y + m, 0], i * 12))
  const g = new THREE.BufferGeometry()
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3))
  return new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color }))
}
