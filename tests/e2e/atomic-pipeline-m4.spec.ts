import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { createDefaultNode, gotoApp, nodeProps, wire } from './helpers'
import { PIPELINE_EXPORT_FORMAT, validatePipelineExport, type PipelineExportFile } from '../../shared/pipelineExport'

// M4 acceptance (docs/PLAN-atomic-pipeline.md): the whole graph exports as
// *.pipeline.json (sidebar entry, pure frontend), and the library panel's top
// promotion-nomination area is data-driven (usage record ≥3 → name + count +
// version chain + "Mark builtin candidate"). Neither scene needs the LLM.

const CSV = 'product,qty,price\nmug,3,8.5\nlamp,1,42.0\n'

test('the sidebar exports the whole graph as *.pipeline.json (code contract fields included)', async ({ page }) => {
	await gotoApp(page)

	// -- A small graph: a table wired into a python code card with a real contract ---
	const sourceId = await createDefaultNode(
		page,
		'table',
		{ text: CSV, op: 'select', columns: 'product,qty,price' },
		{ x: 300, y: 300 }
	)
	const codeId = await createDefaultNode(
		page,
		'code',
		{
			lang: 'py',
			inputCount: 1,
			code: 'def transform(df):\n    df = df.copy()\n    df["total"] = df["qty"] * df["price"]\n    return df\n\noutput = transform(__df)',
			outputSchema: 'product:text, qty:number, price:number, total:number',
			fixture: CSV,
			status: 'verified',
			schemaVersion: 2,
		},
		{ x: 800, y: 300 }
	)
	await wire(page, sourceId, 'output', codeId, 'in1')

	// -- The export entry in the sidebar's header -------------------------------------
	const button = page.locator('.ImagePipelineSidebar-header button[title="Export the whole pipeline as *.pipeline.json"]')
	await expect(button).toBeVisible()
	const download = page.waitForEvent('download')
	await button.click()
	const file = await download

	// -- The file: format + every code-card contract field, no volatile results --------
	expect(file.suggestedFilename()).toMatch(/\.pipeline\.json$/)
	const text = await file.path().then((p) => readFileSync(p!, 'utf8'))
	const data = JSON.parse(text) as PipelineExportFile
	expect(data.format).toBe(PIPELINE_EXPORT_FORMAT)
	expect(data.version).toBe(1)
	expect(data.nodes).toHaveLength(2)
	const verdict = validatePipelineExport(data)
	expect(verdict).toEqual({ ok: true, problems: [] })

	const code = data.nodes.find((n) => n.id === codeId)!
	expect(code.type).toBe('code')
	// The auditable contract: code, declared schemas, fixture, version.
	expect(code.props.code).toContain('transform(__df)')
	expect(code.props.outputSchema).toContain('total:number')
	expect(code.props.fixture).toContain('mug,3')
	expect(code.props.status).toBe('verified')
	expect(code.props.schemaVersion).toBe(2)
	// Volatile run results never ride along.
	expect(code.props.lastOutputs).toBeUndefined()
	expect(code.props.fixtureResult).toBeUndefined()
	// And the wire is in the file.
	expect(data.edges).toHaveLength(1)
	expect(data.edges[0]).toMatchObject({ from: sourceId, to: codeId, fromPort: 'output', toPort: 'in1' })
})

test('the library panel nominates a ≥3-use entry and marks it a builtin candidate', async ({ page }) => {
	test.setTimeout(120_000)
	// -- Seed the e2e library (its own temp dir — never the repo's) with one entry and
	//    three direct use events: the nomination threshold is data, not UI state. ----
	const libraryDir = process.env.E2E_LIBRARY_DIR
	expect(libraryDir, 'playwright.config sets E2E_LIBRARY_DIR').toBeTruthy()
	mkdirSync(libraryDir!, { recursive: true })
	const entry = {
		id: 'add-total-column.v1',
		name: 'add-total-column',
		lang: 'py',
		code: 'output = __df',
		task: 'Add a total column equal to qty times price',
		version: 1,
		parentId: null,
	}
	writeFileSync(join(libraryDir!, 'add-total-column.v1.json'), JSON.stringify(entry))
	writeFileSync(
		join(libraryDir!, 'usage.json'),
		JSON.stringify({
			events: [1, 2, 3].map((i) => ({ key: 'add-total-column.v1', at: `2026-12-0${i}T00:00:00Z`, dedup: `card-${i}#code-${i}` })),
		})
	)

	await gotoApp(page)
	const codeId = await createDefaultNode(page, 'code', { lang: 'py', inputCount: 1 }, { x: 400, y: 300 })

	// -- Open the library panel: the nomination area is its TOP section ----------------
	// Zoom to the card first: the AI block is tall (request + buttons + picker + the
	// nomination rows), and an unzoomed card pushes its lower rows under the canvas's
	// fixed toolbar, where a click never becomes stable.
	await page.evaluate((id: string) => {
		const editor = (window as any).editor
		const bounds = editor.getShapePageBounds(id)
		if (bounds) editor.zoomToBounds(bounds, { targetZoom: 0.8, animation: { duration: 0 } })
	}, codeId)
	await page.waitForTimeout(300)
	await page.locator(`[data-shape-id="${codeId}"] button`, { hasText: 'AI' }).first().click()
	await page.locator(`[data-shape-id="${codeId}"] button`, { hasText: 'From library' }).first().click()
	const promo = page.locator(`[data-shape-id="${codeId}"] .CodeNode-promo`)
	await expect(promo).toBeVisible()
	await expect(promo.locator('.CodeNode-promoRow')).toHaveCount(1)
	const row = promo.locator('.CodeNode-promoRow').first()
	// Entry name + version chain + the use count from the usage record.
	await expect(row.locator('.CodeNode-promoName')).toHaveText('add-total-column · v1')
	await expect(row.locator('.CodeNode-promoUses')).toHaveText('3×')

	// The picker still works (the nomination area is additive, never replaces it):
	// open it BEFORE the marking click — after a TldrawUiButton click the next radix
	// open needs its own event turn (observed flaky the other way round).
	await page.locator(`[data-shape-id="${codeId}"] .CodeNode-libRow .UiSelect-trigger`).click()
	await expect(page.locator('.tlui-menu button', { hasText: 'add-total-column v1' })).toBeVisible()
	await page.keyboard.press('Escape')
	await page.waitForTimeout(200)

	// -- The human nod: mark builtin candidate → the flag lands in the entry file -------
	await row.locator('button', { hasText: 'Mark builtin candidate' }).click()
	await expect(promo.locator('.CodeNode-promoMark')).toHaveText('builtin candidate')
	await expect
		.poll(async () => {
			const marked = JSON.parse(readFileSync(join(libraryDir!, 'add-total-column.v1.json'), 'utf8')) as Record<string, unknown>
			return marked.builtinCandidate
		})
		.toBe(true)
	const list = await page.evaluate(async () => (await (await fetch('/api/pipeline/library')).json()) as { entries: { id: string; builtinCandidate: boolean; uses: number }[] })
	// Find by id: a sibling run's derive may have grown the same family (v2/v3) in the
	// shared e2e library, and the list sorts newest-first within a family.
	expect(list.entries.find((e) => e.id === 'add-total-column.v1')).toMatchObject({ uses: 3, builtinCandidate: true })

	// -- The deliverable: the code card with its nomination area open -------------------
	await page.evaluate((id: string) => {
		const editor = (window as any).editor
		const bounds = editor.getShapePageBounds(id)
		if (bounds) editor.zoomToBounds(bounds, { targetZoom: 0.85, animation: { duration: 0 } })
	}, codeId)
	await page.waitForTimeout(300)
	await page.screenshot({ path: 'docs/refactor/m4-e2e.png' })
})
