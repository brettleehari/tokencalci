import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SOURCE = join(ROOT, 'server', 'price-history.json')
const OUTPUT = join(ROOT, 'data', 'price-history.csv')

async function main() {
  const history = JSON.parse(await readFile(SOURCE, 'utf8'))
  const rows = ['date,model,price_in,price_out,providers']

  for (const point of history.series) {
    for (const [model, price] of Object.entries(point.models)) {
      rows.push([
        point.date,
        model,
        price.in,
        price.out,
        price.providers
      ].join(','))
    }
  }

  await mkdir(dirname(OUTPUT), { recursive: true })
  await writeFile(OUTPUT, rows.join('\n') + '\n')

  console.log(`Exported ${rows.length - 1} rows to data/price-history.csv`)
}

main().catch((error) => {
  console.error(`Failed to export price history: ${error.message}`)
  process.exitCode = 1
})