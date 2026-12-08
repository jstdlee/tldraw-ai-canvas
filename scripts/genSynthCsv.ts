/**
 * M5 (atomic-pipeline): a deterministic synthetic CSV generator for the 1M-row
 * Full-run acceptance (docs/PLAN-atomic-pipeline.md M5: "1M 行不卡画布").
 *
 *   npx tsx scripts/genSynthCsv.ts [rows] [outPath]
 *
 * Default: 1,000,000 rows → data/synth-1m.csv. The file itself is NEVER
 * committed (data/ is gitignored); the M5 e2e writes it into its own per-port
 * temp DATA_DIR via the exported function instead of the CLI.
 *
 * Deterministic (a small LCG, no deps): every run of the same row count
 * produces byte-identical output, so the run's numbers are reproducible.
 */
import { writeFileSync } from 'node:fs'

export const SYNTH_HEADER = 'city,category,value,amount'

const CITIES = ['Paris', 'Oslo', 'Lima', 'Kyoto', 'Nairobi', 'Cairo', 'Sydney', 'Hanoi', 'Bern', 'Dakar', 'Quito', 'Manila']
const CATEGORIES = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta']

/** A tiny deterministic PRNG (the classic MINSTD constants). */
function lcg(seed: number): () => number {
	let state = seed
	return () => {
		state = (state * 48271) % 2147483647
		return state / 2147483647
	}
}

export function synthRows(count: number): string[] {
	const rand = lcg(20261208)
	const lines: string[] = []
	const chunk: string[] = []
	for (let i = 0; i < count; i++) {
		const city = CITIES[Math.floor(rand() * CITIES.length)]
		const category = CATEGORIES[i % CATEGORIES.length]
		const value = Math.round(rand() * 1000) / 10
		const amount = Math.round(value * (1 + (i % 7)) * 100) / 100
		chunk.push(`${city},${category},${value},${amount}`)
		if (chunk.length >= 50_000) {
			lines.push(chunk.join('\n'))
			chunk.length = 0
		}
	}
	if (chunk.length) lines.push(chunk.join('\n'))
	return lines
}

/** Write the synthetic table; the caller owns the path (data/ or a temp dir). */
export function genSynthCsv(rows: number, outPath: string): void {
	writeFileSync(outPath, `${SYNTH_HEADER}\n${synthRows(rows).join('\n')}\n`)
}

const isCli = process.argv[1]?.includes('genSynthCsv')
if (isCli) {
	const rows = Number(process.argv[2] ?? 1_000_000)
	const outPath = process.argv[3] ?? 'data/synth-1m.csv'
	const started = Date.now()
	genSynthCsv(rows, outPath)
	console.log(`wrote ${rows.toLocaleString()} rows to ${outPath} in ${Date.now() - started} ms`)
}
