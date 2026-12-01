// Run: node --test test/
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { area, isInside, isSimple, locate, overlaps } from '../public/plots/geom.js'

const P = (...xy) => { const out = []; for (let i = 0; i < xy.length; i += 2) out.push({ x: xy[i], y: xy[i + 1] }); return out }
const sq = (x, y, s = 10) => P(x, y, x + s, y, x + s, y + s, x, y + s)
const big = P(0, 0, 200, 0, 200, 80, 140, 120, 0, 120)

test('area', () => {
  assert.equal(area(big), 22800)
  assert.equal(area(sq(0, 0)), 100)
  assert.equal(area([...sq(0, 0)].reverse()), 100)
})

test('locate', () => {
  assert.equal(locate({ x: 5, y: 5 }, sq(0, 0)), 1)
  assert.equal(locate({ x: 10, y: 5 }, sq(0, 0)), 0)
  assert.equal(locate({ x: 0, y: 0 }, sq(0, 0)), 0)
  assert.equal(locate({ x: 11, y: 5 }, sq(0, 0)), -1)
})

test('isSimple', () => {
  assert.ok(isSimple(sq(0, 0)))
  assert.ok(!isSimple(P(0, 0, 10, 10, 10, 0, 0, 10)), 'bow-tie')
  assert.ok(!isSimple(P(0, 0, 10, 0, 10, 0, 0, 10)), 'repeated vertex')
  assert.ok(!isSimple(P(0, 0, 5, 0, 10, 0, 7, 0)), 'zero area')
  assert.ok(!isSimple(P(0, 0, 10, 0, 5, 0, 5, 10)), 'folds back along an edge')
})

test('isInside', () => {
  assert.ok(isInside(sq(10, 10), big))
  assert.ok(isInside(sq(0, 0), big), 'sharing the boundary corner and edges')
  assert.ok(isInside(P(0, 0, 200, 0, 200, 80, 0, 80), big), 'sharing whole edges')
  assert.ok(!isInside(sq(195, 10), big), 'sticks out')
  assert.ok(!isInside(sq(150, 100), big), 'crosses the slanted edge')
  assert.ok(!isInside(P(130, 100, 160, 100, 160, 110, 130, 110), big), 'vertices straddle the slanted edge')
  // concave outer: every vertex inside but one edge cuts across the notch
  const U = P(0, 0, 30, 0, 30, 30, 20, 30, 20, 10, 10, 10, 10, 30, 0, 30)
  assert.ok(!isInside(P(5, 25, 25, 25, 25, 28, 5, 28), U), 'edge crosses the notch')
})

test('overlaps', () => {
  assert.ok(!overlaps(sq(0, 0), sq(10, 0)), 'shared edge')
  assert.ok(!overlaps(sq(0, 0), sq(10, 10)), 'shared corner')
  assert.ok(!overlaps(sq(0, 0), sq(10, 5)), 'partly shared edge')
  assert.ok(!overlaps(sq(0, 0), sq(20, 0)), 'apart')
  assert.ok(overlaps(sq(0, 0), sq(5, 5)), 'partial overlap')
  assert.ok(overlaps(sq(0, 0), sq(0, 0)), 'identical')
  assert.ok(overlaps(sq(0, 0), sq(2, 2, 5)), 'contained')
  assert.ok(overlaps(sq(0, 0, 20), sq(0, 0, 10)), 'contained, sharing a corner and two edges')
  assert.ok(overlaps(sq(0, 0), sq(0, 5)), 'offset along a shared side')
  assert.ok(overlaps(P(0, 0, 10, 0, 10, 10, 0, 10), P(-5, 4, 15, 4, 15, 6, -5, 6)), 'cross shape, no vertex inside')
  assert.ok(!overlaps(P(0, 0, 10, 0, 10, 10, 0, 10), P(10, 0, 20, 0, 20, 10, 10, 10)), 'neighbours reusing two points')
})
