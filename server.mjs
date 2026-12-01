// Zero-dependency static server for the DWG viewer example.
// Usage: pnpm start  (or: PORT=8080 node server.mjs)
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('.', import.meta.url))
const port = Number(process.env.PORT) || 5173

// URL prefix -> folder on disk. First match wins.
const mounts = [
  ['/vendor/core/', join(root, 'node_modules/@x-viewer/core/dist')],
  ['/', join(root, 'public')],
]

const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.ttf': 'font/ttf',
  '.svg': 'image/svg+xml',
}

createServer(async (req, res) => {
  try {
    let path = decodeURIComponent(new URL(req.url, 'http://x').pathname)
    if (path.endsWith('/')) path += 'index.html'
    const [prefix, dir] = mounts.find(([p]) => path.startsWith(p))
    const file = resolve(dir, '.' + path.slice(prefix.length - 1))
    if (!file.startsWith(dir + sep)) throw Object.assign(new Error('forbidden'), { code: 'ENOENT' })
    const body = await readFile(file)
    res.writeHead(200, { 'Content-Type': types[extname(file)] ?? 'application/octet-stream' })
    res.end(body)
  } catch (err) {
    const missing = err.code === 'ENOENT' || err.code === 'EISDIR' || err instanceof URIError
    res.writeHead(missing ? 404 : 500).end(missing ? 'Not found' : 'Server error')
    if (!missing) console.error(err)
  }
}).listen(port, '127.0.0.1', () => console.log(`DWG viewer running at http://localhost:${port}`))
