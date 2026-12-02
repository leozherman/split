import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseSurveyCsv, shouldSwap } from '../public/points/csv.js'

test('parses Nr,Code,X,Y with header', () => {
  const { rows, skipped } = parseSurveyCsv('Nr,Code,X,Y\n1,R,6077701.20,580604.47\n2,K,6077710.5,580610\n\n')
  assert.equal(skipped, 0)
  assert.deepEqual(rows, [
    { nr: '1', code: 'R', x: 6077701.2, y: 580604.47, z: 0 },
    { nr: '2', code: 'K', x: 6077710.5, y: 580610, z: 0 },
  ])
})

test('semicolon with decimal commas, BOM, column order from header, bad lines skipped', () => {
  const { rows, skipped } = parseSurveyCsv('﻿Y;X;Nr;Code\r\n580604,47;6077701,20;7;R\r\nfoo;bar;8;R\r\n')
  assert.equal(skipped, 1)
  assert.deepEqual(rows, [{ nr: '7', code: 'R', x: 6077701.2, y: 580604.47, z: 0 }])
})

test('no header falls back to Nr,Code,X,Y order', () => {
  assert.deepEqual(parseSurveyCsv('1,R,10,20').rows, [{ nr: '1', code: 'R', x: 10, y: 20, z: 0 }])
})

test('swap detection', () => {
  const drawing = [{ x: 580000, y: 6077000 }, { x: 581000, y: 6078000 }] // CAD: x = east
  assert.equal(shouldSwap([{ x: 6077701, y: 580604 }], drawing), true) // file: X = north
  assert.equal(shouldSwap([{ x: 580604, y: 6077701 }], drawing), false)
  assert.equal(shouldSwap([{ x: 1, y: 2 }], []), false)
})
