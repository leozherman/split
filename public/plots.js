// "Plots" panel: lists the plots (closed polylines) in the drawing and lets the
// user select them on the list or on the map.
import { DxfParser, THREE } from '@x-viewer/core'
import { area, isInside, isSimple, locate, overlaps, strictlyOnSegment, tolerance } from './plots/geom.js'

const HIT_PX = 10 // how close (in screen pixels) the mouse must be to a point
const UNIT_TO_M = { 1: 0.0254, 2: 0.3048, 4: 0.001, 5: 0.01, 6: 1 } // $INSUNITS -> metres
const ORANGE = 0xff8c00
const RED = 0xff3030
const PINK = 0xff6ec7 // points locked to a border
const CYAN = 0x00c8ff // user plots
const YELLOW = 0xffd400 // plot being drawn
const USER_LAYER = 'USER_PLOTS'
const PLOT_CORNERS = 4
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
      <div class="pp-tools"><button class="pl-new" title="Click ${PLOT_CORNERS} points on the map">+ New plot</button>
        <button class="pl-split" title="Click 2 points on the border of one of your plots to cut it in two">Split</button>
        <button class="pl-csv secondary" title="Download your plots with corner coordinates and areas">Export CSV</button></div>
      <div class="pl-hint" hidden></div>
      <div class="pl-point" hidden>
        <div class="pl-point-head"><b class="pl-point-title">Point</b><span class="pl-point-used"></span><button class="pp-x pl-point-close" title="Done (Esc)">×</button></div>
        <div class="pl-point-row pl-xy">
          <label>X <input class="pl-x" type="number" step="any" /></label>
          <label>Y <input class="pl-y" type="number" step="any" /></label>
        </div>
        <div class="pl-point-row pl-point-edit">
          <label title="Distance moved by each arrow key press (Shift = 10×)">Arrow step <input class="pl-step" type="number" step="any" min="0" value="0.1" /></label>
          <button class="pl-follow secondary" title="The point follows the mouse; click to drop it">Move with mouse</button>
        </div>
        <div class="pl-point-note"></div>
      </div>
      <div class="pp-row pl-summary"><div class="pp-info"></div></div>
      <div class="pp-body"><table><thead><tr><th>#</th><th>Name</th><th>Points</th><th class="num">Area</th><th></th></tr></thead><tbody></tbody></table></div>`
    document.body.append(this.el)
    this.q = (s) => this.el.querySelector(s)
    this.q('.pp-x').onclick = () => this.onClose()
    this.q('.pl-new').onclick = () => (this.draftMode === 'new' ? this.cancelDraft() : (this.cancelDraft(), this.startDraft('new')))
    this.q('.pl-split').onclick = () => (this.draftMode === 'split' ? this.cancelDraft() : (this.cancelDraft(), this.startDraft('split')))
    this.q('.pl-csv').onclick = () => this.exportCsv()
    this.q('.pl-point-close').onclick = () => this.endEdit()
    this.q('.pl-follow').onclick = () => this.editing && this.startMove(this.editing)
    for (const sel of ['.pl-x', '.pl-y']) {
      const input = this.q(sel)
      input.onchange = () => this.applyInputs()
      input.onkeydown = (e) => { if (e.key === 'Enter') input.blur() } // blur fires change
    }
    this.q('tbody').onclick = (e) => {
      const del = e.target.closest('.pl-del')
      if (del) return this.onDeleteClick(del)
      const row = e.target.closest('tr[data-id]')
      if (row) this.select(row.dataset.id, e.shiftKey)
    }

    let down = null
    addEventListener('pointerdown', (e) => { down = [e.clientX, e.clientY] }, true)
    addEventListener('click', (e) => {
      if (this.el.hidden || !this.onDrawing(e)) return
      if (down && Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 4) return // a pan, not a click
      if (this.moving) this.dropPoint()
      else if (this.draft) this.addDraftPoint(e)
      else this.onMapClick(e)
    })
    addEventListener('dblclick', (e) => {
      if (this.el.hidden || this.draft || this.moving || !this.onDrawing(e)) return
      const p = this.pointAtScreen(e)
      if (!p) return
      this.startEdit(p)
    })
    let frame = 0
    addEventListener('mousemove', (e) => {
      if (this.el.hidden || !(this.draft || this.moving)) return
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => (this.moving ? this.onMoveHover(e) : this.onDraftHover(e)))
    })
    // Capture phase: while drawing, Esc must only cancel the drawing. Otherwise the
    // SDK toolbar sees it too and switches the Plots button (and panel) off.
    addEventListener('keydown', (e) => {
      if (!this.el.hidden && this.moving && e.key === 'Escape') { e.stopImmediatePropagation(); return this.cancelMove() }
      if (!this.el.hidden && this.editing && !this.draft && !this.moving) {
        const typing = e.target.closest?.('input, select, textarea')
        if (e.key === 'Escape' && !typing) { e.stopImmediatePropagation(); return this.endEdit() }
        const dir = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] }[e.key]
        if (dir && !typing) {
          e.preventDefault()
          e.stopImmediatePropagation()
          return this.nudge(dir, e.shiftKey ? 10 : 1)
        }
      }
      if (this.el.hidden || !this.draft) return
      if (e.key === 'Escape') { e.stopImmediatePropagation(); this.cancelDraft() }
      if (e.key === 'Backspace' && this.draft.length && !e.target.closest?.('input')) { this.draft.pop(); this.drawDraft() }
    }, true)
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
        this.load()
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
    this.cancelDraft()
    this.cancelMove()
    this.endEdit()
    this.group.removeFromParent()
    this.getViewer()?.enableRender?.()
  }

  destroy() { this.el.remove() }

  reset() {
    this.points.clear()
    this.plots = []
    this.selected.clear()
    this.draft = null
    this.moving = null
    this.editing = null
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

  userPlots() { return this.plots.filter((p) => p.source === 'user') }

  // ---------- saving (browser storage, per file) ----------

  storageKey() { return `plots:${this.fileKey.name}:${this.fileKey.data.byteLength}` }

  // Plots are stored as coordinates; equal coordinates become one shared point again on load.
  save() {
    const plots = this.userPlots().map((p) => ({ name: p.name, points: this.verts(p).map((v) => [v.x, v.y]) }))
    const locks = []
    for (const p of this.points.values()) {
      const L = p.source === 'user' && this.lockOf(p)
      if (L) locks.push([p.x, p.y, L.a.x, L.a.y, L.b.x, L.b.y])
    }
    const data = { plots, locks }
    try { localStorage.setItem(this.storageKey(), JSON.stringify(data)) } catch (err) { console.warn('Could not save plots', err) }
  }

  load() {
    let data = []
    try { data = JSON.parse(localStorage.getItem(this.storageKey()) ?? '[]') } catch {}
    const { plots = [], locks = [] } = Array.isArray(data) ? { plots: data } : data // older saves were a plain list
    for (const p of plots) {
      this.addPlot({ name: p.name, source: 'user', layer: USER_LAYER, pointIds: p.points.map(([x, y]) => this.pointAt(x, y, 'user').id) })
    }
    const find = (x, y) => [...this.points.values()].find((p) => p.x === x && p.y === y)
    for (const [x, y, ax, ay, bx, by] of locks) {
      const p = find(x, y), a = find(ax, ay), b = find(bx, by)
      if (p && a && b) p.lock = { a: a.id, b: b.id }
    }
  }

  // ---------- creating plots ----------

  // mode 'new': click PLOT_CORNERS corners. mode 'split': click 2 points on a plot's border.
  startDraft(mode = 'new') {
    if (!this.fileKey) return
    if (mode === 'split' && !this.userPlots().length) return this.hint('Create a plot first, then split it.', true)
    this.draft = []
    this.draftMode = mode
    const btn = this.q(mode === 'split' ? '.pl-split' : '.pl-new')
    btn.textContent = 'Cancel'
    btn.classList.add('on')
    this.hint(mode === 'split'
      ? 'Click 2 points on the border of one of your plots. The line between them cuts it in two. Esc cancels.'
      : `Click ${PLOT_CORNERS} corners on the map. Clicks near an existing point reuse it. Backspace undoes, Esc cancels.`)
    this.drawDraft()
  }

  cancelDraft() {
    if (!this.draft) return
    this.draft = null
    this.snap = null
    this.cursor = null
    this.draftMode = null
    this.q('.pl-new').textContent = '+ New plot'
    this.q('.pl-split').textContent = 'Split'
    this.q('.pl-new').classList.remove('on')
    this.q('.pl-split').classList.remove('on')
    this.hint(null)
    this.redraw()
  }

  // Existing point under the mouse, else a spot on a nearby plot border, else a free position.
  draftPointFor(e) {
    const p = this.pointAtScreen(e)
    if (p) return { id: p.id, x: p.x, y: p.y }
    const onEdge = this.edgeAtScreen(e)
    if (onEdge) return { id: null, x: onEdge.x, y: onEdge.y, edge: onEdge.edge }
    const w = this.screenToWorld(e)
    return w && { id: null, x: w.x, y: w.y }
  }

  // Nearest plot border within HIT_PX: the exact point on it and which edge it is.
  // Nearest plot border within HIT_PX: the exact point on it and which edge it is.
  // A border's midpoint within HIT_PX wins over a plain spot on a border, so a
  // click near the middle lands exactly in the middle (e.g. to split in equal halves).
  edgeAtScreen(e, accept = () => true) {
    let best = null, bestD = HIT_PX, mid = null, midD = HIT_PX
    for (const plot of this.plots) {
      const vs = this.verts(plot)
      vs.forEach((a, i) => {
        const b = vs[(i + 1) % vs.length]
        if (!accept(a, b)) return
        const sa = this.worldToScreen(a), sb = this.worldToScreen(b)
        const dx = sb.x - sa.x, dy = sb.y - sa.y, len2 = dx * dx + dy * dy
        if (!len2) return
        const edge = { plotId: plot.id, a: a.id, b: b.id }
        const dm = Math.hypot(sa.x + dx / 2 - e.clientX, sa.y + dy / 2 - e.clientY)
        if (dm < midD) { midD = dm; mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, edge } }
        const t = Math.max(0, Math.min(1, ((e.clientX - sa.x) * dx + (e.clientY - sa.y) * dy) / len2))
        const d = Math.hypot(sa.x + t * dx - e.clientX, sa.y + t * dy - e.clientY)
        if (d < bestD) { bestD = d; best = { x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y), edge } }
      })
    }
    return mid ?? best
  }

  onDraftHover(e) {
    if (!this.onDrawing(e)) return
    const p = this.draftPointFor(e)
    this.snap = p && (p.id || p.edge) ? p : null
    this.cursor = p
    this.drawDraft()
  }

  addDraftPoint(e) {
    const p = this.draftPointFor(e)
    if (!p) return
    const same = (a) => (p.id ? a.id === p.id : !a.id && a.x === p.x && a.y === p.y)
    if (this.draft.some(same)) return this.hint('That point is already a corner of this plot.', true)
    if (this.draftMode === 'split') return this.addSplitPoint(p)
    this.draft.push(p)
    if (this.draft.length < PLOT_CORNERS) {
      this.hint(`Corner ${this.draft.length} of ${PLOT_CORNERS} set. Backspace undoes, Esc cancels.`)
      return this.drawDraft()
    }
    const error = this.finishDraft()
    if (error) {
      this.draft.pop() // let the user pick a different last corner
      this.hint(error, true)
      this.drawDraft()
    }
  }

  // ---------- splitting ----------

  // User plots whose border passes through p.
  plotsWithBorderAt(p) {
    return this.userPlots().filter((plot) => locate(p, this.verts(plot)) === 0)
  }

  addSplitPoint(p) {
    if (!this.plotsWithBorderAt(p).length) return this.hint('Click on the border of one of your plots (cyan lines).', true)
    this.draft.push(p)
    if (this.draft.length < 2) {
      this.hint('Point 1 of 2 set. Now click a point on the opposite border. Backspace undoes, Esc cancels.')
      return this.drawDraft()
    }
    const error = this.finishSplit()
    if (error) {
      this.draft.pop()
      this.hint(error, true)
      this.drawDraft()
    }
  }

  // Plot vertices with the split points inserted where they lie on an edge.
  // Works on plain objects, so nothing changes until the split is known to be valid.
  withSplitPoints(plot, cut) {
    const vs = this.verts(plot).map((v) => ({ id: v.id, x: v.x, y: v.y }))
    const eps = tolerance(vs)
    for (const c of cut) {
      if (vs.some((v) => (c.id ? v.id === c.id : Math.hypot(v.x - c.x, v.y - c.y) <= eps))) continue
      const i = vs.findIndex((a, k) => strictlyOnSegment(c, a, vs[(k + 1) % vs.length], eps))
      if (i < 0) return null
      vs.splice(i + 1, 0, { ...c })
    }
    return vs
  }

  // Returns an error message, or null after splitting the plot.
  finishSplit() {
    const cut = this.draft
    const m = { x: (cut[0].x + cut[1].x) / 2, y: (cut[0].y + cut[1].y) / 2 }
    const plot = this.plotsWithBorderAt(cut[0]).find((pl) =>
      locate(cut[1], this.verts(pl)) === 0 && locate(m, this.verts(pl)) === 1)
    if (!plot) return 'Both points must be on the border of the same plot, with the line between them running through its inside.'
    const vs = this.withSplitPoints(plot, cut)
    const find = (c) => vs.findIndex((v) => (c.id ? v.id === c.id : v.x === c.x && v.y === c.y))
    let i = find(cut[0]), j = find(cut[1])
    if (i < 0 || j < 0) return 'Could not place the points on the plot border. Try again a little further from a corner.'
    if (i > j) [i, j] = [j, i]
    const partA = vs.slice(i, j + 1), partB = [...vs.slice(j), ...vs.slice(0, i + 1)]
    if (!isSimple(partA) || !isSimple(partB)) return 'This line would leave the plot or cut it into more than two pieces. Pick another second point.'

    // Valid: create the new points, add them to this plot and to any neighbour sharing that border.
    const ids = cut.map((c) => c.id ?? this.newPoint(c.x, c.y, !!c.edge).id)
    for (const user of this.userPlots()) this.insertPointsOnEdges(user, ids)
    const at = (id) => plot.pointIds.indexOf(id)
    let a = at(ids[0]), b = at(ids[1])
    if (a > b) [a, b] = [b, a]
    const pids = plot.pointIds
    const before = plot.name, total = this.areaOf(plot)
    plot.pointIds = pids.slice(a, b + 1)
    const n = Math.max(0, ...this.userPlots().map((p) => +(/^Plot (\d+)$/.exec(p.name)?.[1] ?? 0))) + 1
    const other = this.addPlot({ name: `Plot ${n}`, source: 'user', layer: USER_LAYER, pointIds: [...pids.slice(b), ...pids.slice(0, a + 1)] })
    this.save()
    this.cancelDraft()
    this.selected = new Set([plot.id, other.id])
    this.render()
    this.hint(`${before} (${this.fmtArea(total)}) split into ${plot.name} (${this.fmtArea(this.areaOf(plot))}) and ${other.name} (${this.fmtArea(this.areaOf(other))}).`)
    return null
  }

  // Returns an error message, or null after adding the plot.
  finishDraft() {
    let corners = this.draft
    if (!isSimple(corners)) {
      // Corners clicked "crosswise": try them in order around their centre.
      const c = corners.reduce((m, p) => ({ x: m.x + p.x / corners.length, y: m.y + p.y / corners.length }), { x: 0, y: 0 })
      corners = [...corners].sort((a, b) => Math.atan2(a.y - c.y, a.x - c.x) - Math.atan2(b.y - c.y, b.x - c.x))
      if (!isSimple(corners)) return 'These corners do not form a valid plot (edges cross or points are in a line). Pick another last corner.'
    }
    if (!this.parentOf(corners)) return 'A new plot must lie completely inside a plot from the drawing. Pick another last corner.'
    const clash = this.userPlots().find((p) => overlaps(corners, this.verts(p)))
    if (clash) return `This would overlap ${clash.name}. Plots may share corners and borders but not area. Pick another last corner.`
    const n = Math.max(0, ...this.userPlots().map((p) => +(/^Plot (\d+)$/.exec(p.name)?.[1] ?? 0))) + 1
    const plot = this.addPlot({
      name: `Plot ${n}`, source: 'user', layer: USER_LAYER,
      pointIds: corners.map((c) => c.id ?? this.newPoint(c.x, c.y, !!c.edge).id),
    })
    this.weld(plot)
    this.save()
    this.cancelDraft()
    this.select(plot.id)
    this.hint(`${plot.name} added.`)
    return null
  }

  // ---------- moving points ----------

  // ---------- editing a point (double-click) ----------

  startEdit(p) {
    this.cancelMove()
    this.editing = p
    this.selected.clear() // the double-click's own clicks may have selected a plot; show only the affected ones
    this.render()
  }

  endEdit() {
    if (!this.editing) return
    this.editing = null
    this.render()
  }

  // Moves the editing point to (x, y) if every plot using it stays valid.
  // Returns true on success; otherwise puts the point back and explains.
  tryMoveTo(x, y) {
    const p = this.editing
    if (!p || p.source !== 'user' || !Number.isFinite(x) || !Number.isFinite(y)) return false
    const from = { x: p.x, y: p.y }
    Object.assign(p, this.constrain(p, x, y))
    const error = this.validate(this.plotsUsing(p.id))
    if (error) {
      Object.assign(p, from)
      this.hint(`${error} The point was not moved.`, true)
      this.render()
      return false
    }
    for (const plot of this.plotsUsing(p.id)) if (plot.source === 'user') this.weld(plot)
    this.save()
    this.hint(null)
    this.render()
    return true
  }

  applyInputs() {
    if (this.editing) this.tryMoveTo(parseFloat(this.q('.pl-x').value), parseFloat(this.q('.pl-y').value))
  }

  nudge([dx, dy], factor) {
    const p = this.editing
    if (!p) return
    if (p.source !== 'user') return this.hint('Points from the drawing cannot be moved.', true)
    const step = (parseFloat(this.q('.pl-step').value) || 0.1) * factor
    const L = this.lockOf(p)
    if (!L) return this.tryMoveTo(p.x + dx * step, p.y + dy * step)
    // Locked: slide along the border, in the direction closest to the arrow pressed.
    const len = Math.hypot(L.b.x - L.a.x, L.b.y - L.a.y), ux = (L.b.x - L.a.x) / len, uy = (L.b.y - L.a.y) / len
    const dot = dx * ux + dy * uy
    if (Math.abs(dot) < 1e-6) return this.hint('This point is locked to its border. Use the arrows that point along the border.', true)
    this.tryMoveTo(p.x + Math.sign(dot) * ux * step, p.y + Math.sign(dot) * uy * step)
  }

  renderEditor() {
    const box = this.q('.pl-point'), p = this.editing
    box.hidden = !p
    if (!p) return
    const editable = p.source === 'user'
    const used = this.plotsUsing(p.id).map((pl) => pl.name)
    const locked = editable && !!this.lockOf(p)
    this.q('.pl-point-title').textContent = !editable ? 'Drawing point' : locked ? 'Your point 🔒 locked to border' : 'Your point'
    this.q('.pl-point').classList.toggle('locked', locked)
    this.q('.pl-point-used').textContent = used.length ? ` — used by ${used.join(', ')}` : ''
    for (const sel of ['.pl-x', '.pl-y']) {
      const input = this.q(sel)
      input.disabled = !editable
      if (document.activeElement !== input || this.moving) input.value = +(sel === '.pl-x' ? p.x : p.y).toFixed(4)
    }
    this.q('.pl-point-edit').hidden = !editable
    this.q('.pl-point-note').textContent = editable
      ? locked
        ? 'It slides only along its border: typed X/Y are moved onto the border, arrows move along it (Shift = 10×). Esc closes.'
        : 'Type X/Y and press Enter, or use the arrow keys (Shift = 10×). Esc closes.'
      : 'Points from the drawing cannot be moved.'
  }

  startMove(p) {
    this.moving = { point: p, from: { x: p.x, y: p.y }, target: null, error: null }
    this.selected.clear() // the double-click's own clicks may have selected a plot; show only the affected ones
    this.hint('Moving the point: move the mouse and click to drop it. It snaps to points and borders. Esc cancels.')
    this.render()
  }

  cancelMove() {
    if (!this.moving) return
    Object.assign(this.moving.point, this.moving.from)
    this.moving = null
    this.hint(null)
    this.render()
  }

  // Plots that use the given point.
  plotsUsing(id) { return this.plots.filter((p) => p.pointIds.includes(id)) }

  onMoveHover(e) {
    if (!this.onDrawing(e)) return
    const m = this.moving, p = m.point
    const locked = !!this.lockOf(p)
    // Free points snap to another point (they will be merged) or to a border not
    // touching this point. Locked points only slide along their border.
    const other = !locked && this.pointAtScreen(e, [...this.points.keys()].filter((id) => id !== p.id))
    const edge = !locked && !other && this.edgeAtScreen(e, (a, b) => a.id !== p.id && b.id !== p.id)
    const raw = other || edge || this.screenToWorld(e)
    const w = raw && (locked ? this.constrain(p, raw.x, raw.y) : raw)
    if (!w) return
    m.target = other || null
    p.x = w.x
    p.y = w.y
    m.error = this.validate(this.plotsUsing(p.id))
    this.hint(m.error ?? 'Click to drop the point here. Esc cancels.', !!m.error)
    this.render()
  }

  dropPoint() {
    const m = this.moving
    if (m.error) return this.hint(m.error, true)
    let p = m.point
    if (m.target) { // merge into the point it was dropped on
      for (const plot of this.plotsUsing(p.id)) plot.pointIds = plot.pointIds.map((id) => (id === p.id ? m.target.id : id))
      this.points.delete(p.id)
      p = m.target
    }
    for (const plot of this.plotsUsing(p.id)) if (plot.source === 'user') this.weld(plot)
    this.moving = null
    this.editing = p
    this.save()
    this.hint('Point moved.')
    this.render()
  }

  // Error message if any of these plots became invalid, else null.
  validate(changed) {
    const users = this.userPlots()
    for (const plot of changed) {
      if (plot.source !== 'user') continue
      const vs = this.verts(plot)
      if (!isSimple(vs)) return `${plot.name} would have crossing or touching edges here.`
      if (!this.parentOf(vs)) return `${plot.name} would stick out of the drawing plot here.`
      const clash = users.find((o) => o !== plot && overlaps(vs, this.verts(o)))
      if (clash) return `${plot.name} would overlap ${clash.name} here.`
    }
    return null
  }

  // Make shared borders share points: a corner of one user plot lying in the
  // middle of another user plot's edge is inserted into that edge (both ways).
  weld(plot) {
    const others = this.userPlots().filter((p) => p !== plot)
    for (const other of others) this.insertPointsOnEdges(other, plot.pointIds)
    const candidates = new Set(others.flatMap((p) => p.pointIds))
    for (const dwg of this.plots) if (dwg.source === 'dwg') dwg.pointIds.forEach((id) => candidates.add(id))
    this.insertPointsOnEdges(plot, candidates)
  }

  insertPointsOnEdges(plot, ids) {
    const eps = tolerance(this.verts(plot))
    for (const id of ids) {
      if (plot.pointIds.includes(id)) continue
      const p = this.points.get(id)
      const n = plot.pointIds.length
      for (let i = 0; i < n; i++) {
        const a = this.points.get(plot.pointIds[i]), b = this.points.get(plot.pointIds[(i + 1) % n])
        if (strictlyOnSegment(p, a, b, eps)) { plot.pointIds.splice(i + 1, 0, id); break }
      }
    }
  }

  // Smallest drawing (DWG) plot that contains the polygon.
  parentOf(poly) {
    let best = null
    for (const plot of this.plots) {
      if (plot.source !== 'dwg') continue
      const vs = this.verts(plot)
      if (isInside(poly, vs) && (!best || area(vs) < best.a)) best = { plot, a: area(vs) }
    }
    return best?.plot ?? null
  }

  // onBorder: the point was placed on an existing border, so it is locked to it.
  newPoint(x, y, onBorder = false) {
    const p = { id: `p${this.nextId++}`, x, y, source: 'user' }
    if (onBorder) p.lock = this.borderAt(p)
    this.points.set(p.id, p)
    return p
  }

  // The longest plot edge passing through p (not ending at p): { a, b } point ids, or null.
  borderAt(p) {
    let best = null
    for (const plot of this.plots) {
      const vs = this.verts(plot)
      const eps = tolerance(vs, [p])
      vs.forEach((a, i) => {
        const b = vs[(i + 1) % vs.length]
        if (a.id === p.id || b.id === p.id || !strictlyOnSegment(p, a, b, eps)) return
        const len = Math.hypot(b.x - a.x, b.y - a.y)
        if (!best || len > best.len) best = { a: a.id, b: b.id, len }
      })
    }
    return best && { a: best.a, b: best.b }
  }

  // The border segment a locked point slides on, or null if it is free.
  lockOf(p) {
    const a = p?.lock && this.points.get(p.lock.a), b = p?.lock && this.points.get(p.lock.b)
    return a && b ? { a, b } : null
  }

  // Where (x, y) ends up for this point: unchanged if free, else the nearest spot on its border.
  constrain(p, x, y) {
    const L = this.lockOf(p)
    if (!L) return { x, y }
    const { a, b } = L, dx = b.x - a.x, dy = b.y - a.y
    const t = Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / (dx * dx + dy * dy)))
    return { x: a.x + t * dx, y: a.y + t * dy }
  }


  // ---------- deleting ----------

  // First click arms the button, a second click within 3 s deletes.
  onDeleteClick(btn) {
    const id = btn.closest('tr').dataset.id
    if (btn.classList.contains('armed')) return this.deletePlot(id)
    btn.classList.add('armed')
    btn.textContent = 'Delete?'
    setTimeout(() => { btn.classList.remove('armed'); btn.textContent = '✕' }, 3000)
  }

  // Removes the plot and the points no other plot uses.
  deletePlot(id) {
    const plot = this.plot(id)
    if (!plot || plot.source !== 'user') return
    this.plots = this.plots.filter((p) => p !== plot)
    this.selected.delete(id)
    for (const pid of plot.pointIds) if (!this.plots.some((p) => p.pointIds.includes(pid))) this.points.delete(pid)
    if (this.editing && !this.points.has(this.editing.id)) this.editing = null
    this.save()
    this.render()
    this.hint(`${plot.name} deleted. Points shared with other plots were kept.`)
  }

  // ---------- export ----------

  // One row per corner. Point IDs are numbered across the export, so a corner
  // shared by several plots has the same ID in each of them.
  csv() {
    const ids = new Map()
    const areaCol = this.unitToM ? 'area_m2' : 'area_units2'
    const lines = [`plot,layer,points,${areaCol},corner,point_id,x,y`]
    for (const plot of this.userPlots()) {
      const a = this.areaOf(plot) * (this.unitToM ? this.unitToM ** 2 : 1)
      this.verts(plot).forEach((v, i) => {
        if (!ids.has(v.id)) ids.set(v.id, `P${ids.size + 1}`)
        lines.push([csvCell(plot.name), plot.layer, plot.pointIds.length, a.toFixed(4), i + 1, ids.get(v.id), v.x, v.y].join(','))
      })
    }
    return lines.join('\n') + '\n'
  }

  exportCsv() {
    if (!this.userPlots().length) return this.hint('Create a plot first, then export.', true)
    const a = document.createElement('a')
    a.href = URL.createObjectURL(new Blob([this.csv()], { type: 'text/csv' }))
    a.download = `${this.fileKey.name.replace(/\.\w+$/, '')}-plots.csv`
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 1000)
  }

  hint(text, isError = false) {
    const h = this.q('.pl-hint')
    h.hidden = !text
    h.textContent = text ?? ''
    h.classList.toggle('error', isError)
  }

  drawDraft() {
    this.redraw()
    if (!this.draft) return
    const m = this.markerSize()
    const pts = [...this.draft]
    const tail = this.snap ?? this.cursor
    if (tail && pts.length) this.add(polyline([...pts, tail], YELLOW))
    else if (pts.length > 1) this.add(polyline(pts, YELLOW))
    if (pts.length) this.add(crosses(pts, m, YELLOW))
    if (this.snap) this.add(square(this.snap, m * 1.5, YELLOW))
    this.getViewer()?.enableRender?.()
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
    if (!this.draft) this.hint(null)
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
    for (const plot of this.userPlots()) this.add(outline(this.verts(plot), CYAN))
    const shown = new Set(this.selected)
    const focus = this.moving?.point ?? this.editing
    if (focus) for (const p of this.plotsUsing(focus.id)) shown.add(p.id)
    for (const id of shown) {
      const vs = this.verts(this.plot(id))
      this.add(fillMesh(vs, ORANGE, 0.35))
      this.add(outline(vs, ORANGE))
      const locked = vs.filter((v) => this.lockOf(v))
      this.add(crosses(vs.filter((v) => !this.lockOf(v)), m, RED))
      if (locked.length) this.add(crosses(locked, m, PINK))
      for (const v of locked) this.add(diamond(v, m * 0.7, PINK))
    }
    if (focus) this.add(square(focus, m * 1.5, this.moving?.error ? RED : this.lockOf(focus) ? PINK : YELLOW))
    this.getViewer()?.enableRender?.()
  }

  // Overlays all go in three.js's transparent pass, so renderOrder alone decides
  // the stacking: fill < outlines < crosses/markers.
  add(obj) {
    obj.renderOrder = TOP + (obj.isMesh ? 0 : obj.isLineSegments ? 2 : 1)
    obj.material.depthTest = false
    obj.material.transparent = true
    this.group.add(obj)
  }

  // ---------- panel ----------

  setInfo(text) {
    this.q('.pp-info').textContent = text
    this.q('tbody').replaceChildren()
  }

  render() {
    this.renderEditor()
    const total = [...this.selected].reduce((s, id) => s + this.areaOf(this.plot(id)), 0)
    const sel = [...this.selected].map((id) => this.plot(id))
    this.q('.pp-info').innerHTML = !this.plots.length
      ? 'No plots (closed polylines) found in this drawing.'
      : sel.length === 0 ? `${this.plots.length} plot(s). Click one in the list or on the map; Shift+click to select several.`
      : sel.length === 1 ? `<b>${esc(sel[0].name)}</b> — ${sel[0].pointIds.length} points — area <b>${this.fmtArea(total)}</b>`
      : `<b>${sel.length} plots</b> selected — total area <b>${this.fmtArea(total)}</b>`
    this.q('tbody').innerHTML = this.plots.map((p, i) =>
      `<tr data-id="${p.id}" class="${this.selected.has(p.id) ? 'sel' : ''}"><td>${i + 1}</td>` +
      `<td title="Layer: ${esc(p.layer)}">${p.source === 'user' ? '<span class="pl-dot"></span>' : ''}${esc(p.name)}</td><td>${p.pointIds.length}</td><td class="num">${this.fmtArea(this.areaOf(p))}</td>` +
      `<td>${p.source === 'user' ? '<button class="pl-del" title="Delete this plot">✕</button>' : ''}</td></tr>`).join('')
    this.redraw()
  }
}

const csvCell = (v) => (/[",\n]/.test(v) ? `"${String(v).replace(/"/g, '""')}"` : v)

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

function polyline(vs, color) {
  const g = new THREE.BufferGeometry().setFromPoints(vs.map((v) => new THREE.Vector3(v.x, v.y, 0)))
  return new THREE.Line(g, new THREE.LineBasicMaterial({ color }))
}

function diamond(p, m, color) {
  return outline([{ x: p.x, y: p.y - m }, { x: p.x + m, y: p.y }, { x: p.x, y: p.y + m }, { x: p.x - m, y: p.y }], color)
}

function square(p, m, color) {
  return outline([{ x: p.x - m, y: p.y - m }, { x: p.x + m, y: p.y - m }, { x: p.x + m, y: p.y + m }, { x: p.x - m, y: p.y + m }], color)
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
