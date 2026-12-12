import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const history = JSON.parse(
  readFileSync(new URL('../server/price-history.json', import.meta.url), 'utf8')
)

const csv = readFileSync(
  new URL('../data/price-history.csv', import.meta.url), 'utf8'
)

test('price history CSV matches the source JSON exactly', () => {
  const lines = csv.trimEnd().split(/\r?\n/)

  assert.equal(lines[0], 'date,model,price_in,price_out,providers')

  const expected = []

  for (const point of history.series) {
    for (const [model, price] of Object.entries(point.models)) {
      expected.push([
        point.date,
        model,
        price.in,
        price.out,
        price.providers
      ].join(','))
    }
  }

  assert.deepEqual(lines.slice(1), expected)
})