// Pure 2D polygon helpers for the Plots feature. A polygon is an array of
// {x, y} vertices without a repeated closing vertex.

// Tolerance used for "on the boundary" decisions, scaled to the polygons' size.
export function tolerance(...polys) {
  let m = 0
  for (const poly of polys) for (const p of poly) m = Math.max(m, Math.abs(p.x), Math.abs(p.y))
  return Math.max(m, 1) * 1e-9
}

export function signedArea(poly) {
  let a = 0
  for (let i = 0, n = poly.length; i < n; i++) {
    const p = poly[i], q = poly[(i + 1) % n]
    a += p.x * q.y - q.x * p.y
  }
  return a / 2
}

export const area = (poly) => Math.abs(signedArea(poly))

const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x)

export function onSegment(p, a, b, eps) {
  const len = Math.hypot(b.x - a.x, b.y - a.y)
  if (Math.abs(cross(a, b, p)) > eps * Math.max(len, 1)) return false
  return p.x >= Math.min(a.x, b.x) - eps && p.x <= Math.max(a.x, b.x) + eps &&
    p.y >= Math.min(a.y, b.y) - eps && p.y <= Math.max(a.y, b.y) + eps
}

// 1 = strictly inside, 0 = on the boundary, -1 = outside.
export function locate(p, poly, eps = tolerance(poly, [p])) {
  let inside = false
  for (let i = 0, n = poly.length, j = n - 1; i < n; j = i++) {
    const a = poly[i], b = poly[j]
    if (onSegment(p, a, b, eps)) return 0
    if ((a.y > p.y) !== (b.y > p.y) && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside
  }
  return inside ? 1 : -1
}

// Segments a-b and c-d cross at a single point interior to both
// (touching at endpoints or running along each other does not count).
export function properlyCross(a, b, c, d, eps) {
  const d1 = cross(c, d, a), d2 = cross(c, d, b), d3 = cross(a, b, c), d4 = cross(a, b, d)
  const s = (v, len) => (Math.abs(v) <= eps * Math.max(len, 1) ? 0 : Math.sign(v))
  const lcd = Math.hypot(d.x - c.x, d.y - c.y), lab = Math.hypot(b.x - a.x, b.y - a.y)
  return s(d1, lcd) * s(d2, lcd) < 0 && s(d3, lab) * s(d4, lab) < 0
}

// p lies on segment a-b, away from both ends.
export function strictlyOnSegment(p, a, b, eps) {
  const far = (q) => Math.hypot(p.x - q.x, p.y - q.y) > eps
  return far(a) && far(b) && onSegment(p, a, b, eps)
}

const edges = (poly) => poly.map((p, i) => [p, poly[(i + 1) % poly.length]])
const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 })

// A point strictly inside a simple polygon (centroid of an "ear" triangle).
export function interiorPoint(poly, eps = tolerance(poly)) {
  const n = poly.length
  const ccw = signedArea(poly) > 0
  for (let i = 0; i < n; i++) {
    const a = poly[(i + n - 1) % n], b = poly[i], c = poly[(i + 1) % n]
    const turn = cross(a, b, c)
    if (ccw ? turn <= 0 : turn >= 0) continue // reflex or flat corner
    const t = { x: (a.x + b.x + c.x) / 3, y: (a.y + b.y + c.y) / 3 }
    if (locate(t, poly, eps) === 1) return t
  }
  return null
}

// No repeated vertices, no zero area, and no edge crosses or touches a
// non-adjacent edge (so a "bow-tie" quadrilateral is rejected).
export function isSimple(poly) {
  const n = poly.length
  if (n < 3) return false
  const eps = tolerance(poly)
  if (area(poly) <= eps) return false
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
    if (Math.hypot(poly[i].x - poly[j].x, poly[i].y - poly[j].y) <= eps) return false
  }
  const es = edges(poly)
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
    if (j === i + 1 || (i === 0 && j === n - 1)) continue // neighbours share a vertex
    const [a, b] = es[i], [c, d] = es[j]
    if (properlyCross(a, b, c, d, eps) || onSegment(a, c, d, eps) || onSegment(b, c, d, eps) ||
      onSegment(c, a, b, eps) || onSegment(d, a, b, eps)) return false
  }
  return true
}

// Inner lies inside outer; sharing boundary points and edges is allowed.
export function isInside(inner, outer) {
  const eps = tolerance(inner, outer)
  if (inner.some((p) => locate(p, outer, eps) < 0)) return false
  for (const [a, b] of edges(inner)) {
    if (locate(mid(a, b), outer, eps) < 0) return false
    for (const [c, d] of edges(outer)) if (properlyCross(a, b, c, d, eps)) return false
  }
  return true
}

// The two polygons share interior area. Touching along edges or at points is fine.
export function overlaps(p1, p2) {
  const eps = tolerance(p1, p2)
  for (const [a, b] of edges(p1)) for (const [c, d] of edges(p2)) if (properlyCross(a, b, c, d, eps)) return true
  for (const [inner, outer] of [[p1, p2], [p2, p1]]) {
    if (inner.some((p) => locate(p, outer, eps) === 1)) return true
    if (edges(inner).some(([a, b]) => locate(mid(a, b), outer, eps) === 1)) return true
    const ip = interiorPoint(inner, eps)
    if (ip && locate(ip, outer, eps) === 1) return true
  }
  return false
}
