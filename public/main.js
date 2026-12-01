import { Viewer2d } from '@x-viewer/core'
import {
  BottomBarPlugin,
  LayerManagerPlugin,
  MeasurementPlugin,
  ToolbarMenuId,
  ToolbarMenuType,
  Viewer2dToolbarPlugin,
} from '@x-viewer/plugins'
import { PointsPanel } from './points.js'
import { PlotsPanel } from './plots.js'

// SHX fonts used to render text in drawings (from the x-viewer examples).
const FONTS = ['/fonts/hztxt.shx', '/fonts/simplex.shx']

const $ = (id) => document.getElementById(id)
let viewer
let plugins = []
let loadToken = 0
let currentFile = null // { name, data } of the drawing on screen, for the Points panel
let toolbar

const POINTS_MENU_ID = 'Points'
const pointsPanel = new PointsPanel({
  getFile: () => currentFile,
  getViewer: () => viewer,
  onClose: () => toolbar?.setActive(POINTS_MENU_ID, false),
})

const PLOTS_MENU_ID = 'Plots'
const plotsPanel = new PlotsPanel({
  getFile: () => currentFile,
  getViewer: () => viewer,
  onClose: () => toolbar?.setActive(PLOTS_MENU_ID, false),
})

function setStatus(text, isError = false) {
  $('status').textContent = text
  $('status').classList.toggle('error', isError)
}

// A fresh viewer per file: the first model loaded into a Viewer2d becomes the
// "master" drawing, so reusing one viewer would overlay files on each other.
// Returns null if a newer file was opened while this one was setting up.
async function createViewer(token) {
  // Plugins are not destroyed with the viewer, so tear them down first.
  plugins.forEach((p) => p.destroy())
  plugins = []
  viewer?.destroy()
  $('viewer').replaceChildren()
  const v = (viewer = new Viewer2d({
    containerId: 'viewer',
    enableSpinner: true,
    enableProgressBar: true,
    enableLayoutBar: true,
    enableLocalCache: false,
  }))
  await v.setFont(FONTS)
  if (token !== loadToken) return null

  let layers
  toolbar = new Viewer2dToolbarPlugin(v, {
    menuConfig: {
      [ToolbarMenuId.Layers]: {
        onActive: () => {
          if (!layers) {
            layers = new LayerManagerPlugin(v)
            plugins.push(layers)
            // Keep the toolbar button in sync when the panel is closed with its own X.
            layers.addEventListener('visibilitychange', (visible) => {
              if (toolbar.isActive(ToolbarMenuId.Layers) !== visible) toolbar.setActive(ToolbarMenuId.Layers, visible)
            })
          }
          layers.setVisible(true)
        },
        onDeactive: () => layers?.setVisible(false),
      },
      [POINTS_MENU_ID]: {
        icon: { default: 'icon-location-filled', active: 'icon-location-filled', iconFont: 'x-viewer-iconfont2' },
        menuName: 'Points',
        type: ToolbarMenuType.ToggleButton,
        onActive: () => pointsPanel.show(),
        onDeactive: () => pointsPanel.hide(),
      },
      [PLOTS_MENU_ID]: {
        icon: { default: 'icon-measure-area-color', active: 'icon-measure-area-color' },
        menuName: 'Plots',
        type: ToolbarMenuType.ToggleButton,
        onActive: () => plotsPanel.show(),
        onDeactive: () => plotsPanel.hide(),
      },
    },
    // The SDK replaces groups 0-3 with its defaults, so a custom button needs
    // its own group (index 4), which renders after Settings.
    groupConfig: [[], [], [], [], [POINTS_MENU_ID, PLOTS_MENU_ID]],
  })
  plugins = [toolbar, new MeasurementPlugin(v), new BottomBarPlugin(v)]
  return v
}

async function openDrawing(name, data) {
  const token = ++loadToken
  pointsPanel.hide()
  plotsPanel.hide()
  // Keep our own copy: the loader may take ownership of the buffer it is given.
  currentFile = { name, data: data.slice(0) }
  $('empty').hidden = true
  setStatus(`Loading ${name}…`)
  try {
    const v = await createViewer(token)
    if (!v) return // a newer file was opened meanwhile
    await v.loadModel({ modelId: 'drawing', name, src: name, data }, (e) => {
      if (token === loadToken && e.total) setStatus(`Loading ${name}… ${Math.round((e.loaded * 100) / e.total)}%`)
    })
    if (token !== loadToken) return
    v.goToHomeView()
    setStatus(name)
  } catch (err) {
    if (token !== loadToken) return
    console.error(err)
    setStatus(`Could not open ${name}: ${err?.message ?? err}`, true)
  }
}

async function openFile(file) {
  if (!file) return
  if (!/\.(dwg|dxf)$/i.test(file.name)) return setStatus(`${file.name} is not a DWG or DXF file`, true)
  openDrawing(file.name, await file.arrayBuffer())
}

$('open').onclick = () => $('file').click()
$('file').onchange = (e) => {
  openFile(e.target.files[0])
  e.target.value = '' // allow re-opening the same file
}
$('sample').onclick = async () => {
  const res = await fetch('/samples/sample.dwg')
  openDrawing('sample.dwg', await res.arrayBuffer())
}

// Drag and drop anywhere on the page.
let dragDepth = 0
addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; document.body.classList.add('dragging') })
addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragging') } })
addEventListener('dragover', (e) => e.preventDefault())
addEventListener('drop', (e) => {
  e.preventDefault()
  dragDepth = 0
  document.body.classList.remove('dragging')
  openFile(e.dataTransfer.files[0])
})

window.getViewer = () => viewer
window.getToolbar = () => toolbar
window.getPlots = () => plotsPanel // handy for poking at the API from DevTools
