import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Response } from '@playwright/test'
import { createDefaultNode, getNodeRun, gotoApp, nodeLocator, nodeProps, wire, zoomToFit } from './helpers'
import { genSynthCsv } from '../../scripts/genSynthCsv'
import type { FullRunReply } from '../../shared/fullRun'

/**
 * M5 acceptance (docs/PLAN-atomic-pipeline.md): chart atoms + Full run — a 1M-row
 * pipeline executes ON THE SERVER and the browser never receives a big frame.
 *
 * Scene 1: read_csv(data file) → code (python full groupby) → chart_line, run by
 * the sidebar's Full run button over the FULL 1M-row table; the cards answer
 * summary badges, the chart card renders its aggregated draw data, and the
 * fullrun HTTP response (the ONLY thing that crosses to the browser) stays
 * summary-sized. Timing/memory land in test-results/m5-metrics.json for the
 * run notes; the screenshot lands in docs/refactor/m5-e2e.png.
 *
 * Scene 2: the card's daily data-file mode — the ≤10k head preview through the
 * card's own run, with the source named in lastInfo, and the guarded API.
 */

// The per-port temp DATA_DIR playwright.config derives (same value the API server got).
const DATA_DIR = process.env.E2E_DATA_DIR
expect(DATA_DIR, 'playwright.config sets E2E_DATA_DIR').toBeTruthy()

function captureFullRun(page: import('@playwright/test').Page): { bytes: () => number; reply: () => FullRunReply | null } {
	let size = 0
	let reply: FullRunReply | null = null
	page.on('response', (response: Response) => {
		if (!response.url().includes('/api/pipeline/fullrun')) return
		void response.body().then((body) => {
			size += body.length
			try {
				reply = JSON.parse(body.toString('utf8')) as FullRunReply
			} catch {
				// the size assertion still applies
			}
		})
	})
	return { bytes: () => size, reply: () => reply }
}

test('Full run executes read_csv → code (python groupby) → chart_line over 1M rows, server-side', async ({ page }) => {
	test.setTimeout(300_000)

	// -- The synthetic 1M-row file, in the e2e's own DATA_DIR (never the repo's) ------
	genSynthCsv(1_000_000, join(DATA_DIR!, 'synth-1m.csv'))

	const captured = captureFullRun(page)
	await gotoApp(page)

	// -- The three-card chain ---------------------------------------------------------
	const sourceId = await createDefaultNode(
		page,
		'table',
		{ source: 'data', dataFile: 'synth-1m.csv', op: 'select', columns: 'city,amount' },
		{ x: 100, y: 200 }
	)
	const codeId = await createDefaultNode(
		page,
		'code',
		{
			lang: 'py',
			code: '__df.groupby("city", as_index=False, sort=False).agg(total=("amount", "sum"), n=("city", "size"))',
			outputSchema: 'city:text, total:number, n:number',
			status: 'verified',
			schemaVersion: 1,
		},
		{ x: 700, y: 200 }
	)
	const chartId = await createDefaultNode(page, 'chart_line', { x: 'city', y: 'total', agg: 'sum', title: 'Amount by city' }, { x: 1250, y: 200 })
	await wire(page, sourceId, 'output', codeId, 'in1')
	await wire(page, codeId, 'output', chartId, 'data')
	// The chart card sits at x=1250 — off-canvas shapes get culled from the DOM.
	await zoomToFit(page)

	// -- Full run from the sidebar ----------------------------------------------------
	const button = page.locator('.ImagePipelineSidebar-header button[title^="Full run"]').first()
	await expect(button).toBeVisible()
	await button.click()

	// Every card lands on its full-run summary badge.
	await expect.poll(async () => (await getNodeRun(page, sourceId))?.status, { timeout: 240_000 }).toBe('ok')
	const sourceRun = await getNodeRun(page, sourceId)
	expect(sourceRun?.message).toContain('1,000,000 rows')

	await expect.poll(async () => (await getNodeRun(page, codeId))?.status, { timeout: 240_000 }).toBe('ok')
	const codeRun = await getNodeRun(page, codeId)
	expect(codeRun?.message).toContain('12 rows × 3 cols')

	await expect.poll(async () => (await getNodeRun(page, chartId))?.status, { timeout: 240_000 }).toBe('ok')
	const chartRun = await getNodeRun(page, chartId)
	expect(chartRun?.message).toContain('full run')

	// The chart card received its aggregated draw data and renders it.
	const chartProps = await nodeProps<{ chartData: string; rowCount: number; error: string | null }>(page, chartId)
	expect(chartProps.error).toBeNull()
	const chart = JSON.parse(chartProps.chartData) as { kind: string; rowCount: number; labels: string[]; series: { values: (number | null)[] }[] }
	// The chart's draw table is the aggregated 12-city result; the 1M is the source card's summary.
	expect(chart.rowCount).toBe(12)
	expect(chart.labels).toHaveLength(12)
	expect(chart.series[0].values).toHaveLength(12)
	expect(chart.series[0].values.every((v) => typeof v === 'number' && v > 0)).toBe(true)
	await expect(nodeLocator(page, chartId).locator('.ChartAtomicNode-svg')).toBeVisible()

	// -- The browser never saw a big frame --------------------------------------------
	// The fullrun response is the ONLY big-run payload the page receives; it must be
	// summary-sized (≤10k sample rows per card), not a 1M-row table (~25 MB).
	const bytes = captured.bytes()
	expect(bytes).toBeGreaterThan(0)
	expect(bytes, 'fullrun response stays summary-sized').toBeLessThan(3_000_000)
	const reply = captured.reply()
	expect(reply?.ok).toBe(true)
	for (const node of reply!.nodes) {
		expect(node.summary.rows?.length ?? 0, `node ${node.id} sample stays ≤10k`).toBeLessThanOrEqual(10_000)
	}

	// -- Metrics for the run notes ----------------------------------------------------
	mkdirSync('test-results', { recursive: true })
	const typeOf = new Map([
		[sourceId, 'table (data file + select)'],
		[codeId, 'code (python groupby)'],
		[chartId, 'chart_line'],
	])
	const nodes = reply!.nodes.map((node) => ({
		id: typeOf.get(node.id) ?? node.id,
		status: node.status,
		ms: node.ms,
		cached: node.cached ?? false,
		rowCount: node.summary.rowCount ?? null,
		maxrssKb: node.summary.maxrssKb ?? null,
	}))
	const metrics = {
		rows: 1_000_000,
		totalMs: reply!.totalMs,
		cacheHits: reply!.cacheHits,
		fullrunResponseBytes: bytes,
		nodes,
		workerPeakMaxrssKb: Math.max(0, ...nodes.map((node) => node.maxrssKb ?? 0)),
	}
	writeFileSync(join('test-results', 'm5-metrics.json'), JSON.stringify(metrics, null, 2))

	// -- The acceptance screenshot ----------------------------------------------------
	await zoomToFit(page)
	await page.waitForTimeout(400)
	await page.screenshot({ path: 'docs/refactor/m5-e2e.png', fullPage: false })
})

test('the card data-file mode previews the ≤10k head and names its source', async ({ page }) => {
	test.setTimeout(120_000)

	// 10,050 rows: the preview window (10k) must truncate, the full file is bigger.
	genSynthCsv(10_050, join(DATA_DIR!, 'synth-10k.csv'))

	await gotoApp(page)

	// The guarded API: the head window with row counts, and a refusal outside the whitelist.
	const head = await page.request.get('/api/pipeline/data-file?path=synth-10k.csv')
	expect(head.ok()).toBe(true)
	const headData = (await head.json()) as { csv: string; rowCount: number; truncated: boolean }
	expect(headData.rowCount).toBe(10_000)
	expect(headData.truncated).toBe(true)
	expect(headData.csv.startsWith('city,category,value,amount\n')).toBe(true)
	const evil = await page.request.get('/api/pipeline/data-file?path=../ai-config.json')
	expect(evil.ok()).toBe(false)

	// The card's own run reads that same ≤10k preview and names the source in lastInfo.
	const sourceId = await createDefaultNode(page, 'table', { source: 'data', dataFile: 'synth-10k.csv', op: 'head', with: '5' }, { x: 400, y: 300 })
	await page.locator(`[data-shape-id="${sourceId}"] .NodeShape-footer > button`).first().click()
	await expect
		.poll(
			async () => {
				const run = await getNodeRun(page, sourceId)
				return run?.status
			},
			{ timeout: 60_000 }
		)
		.toBe('ok')
	const props = await nodeProps<{ lastInfo: string; lastOutput: string; error: string | null }>(page, sourceId)
	expect(props.error).toBeNull()
	expect(props.lastInfo).toContain('data/synth-10k.csv')
	expect(props.lastInfo).toContain('first 10,000 rows')
	expect(props.lastInfo).toContain('5 rows × 4 columns')
})
