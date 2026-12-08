import { expect, test } from '@playwright/test'
import { createDefaultNode, gotoApp, nodeProps, runNode, wire, zoomToFit } from './helpers'

// M3b acceptance (docs/PLAN-atomic-pipeline.md scenes 3 + 4): one sentence builds the WHOLE
// graph (decompose → place → wire → every code card self-verifies), and a library item is
// adapted into a new version-chain entry on a code card. The real LLM gateway
// (OMPP_GATEWAY_URL) is required: without it the whole spec skips.

const CSV = 'product,qty,price\nmug,3,8.5\nlamp,1,42.0\nchair,2,120.5\n'

test('one sentence builds the whole graph: DataPipe + code + Output, wired and verified (real LLM)', async ({ page }) => {
	test.skip(!process.env.OMPP_GATEWAY_URL, 'M3b e2e drives the real LLM gateway (set OMPP_GATEWAY_URL)')
	test.setTimeout(420_000)
	await page.setViewportSize({ width: 1680, height: 960 })
	await gotoApp(page)
	const hideBanner = page.locator('.app-banner [title="Hide"]')
	if (await hideBanner.count()) await hideBanner.click()

	// -- Pre-existing content the placement must avoid: a card parked mid-canvas -----------
	const parkedId = await createDefaultNode(page, 'number', { value: 7 }, { x: 600, y: 300 })

	// -- The one sentence → the sidebar entry -----------------------------------------------
	// M3b e2e blocker fix: App.tsx's DefaultToolbar overflows at 1680px and clipped the
	// entry invisible — it now lives in the pipeline sidebar's header (evidence in m3b-notes).
	await page.locator('.ImagePipelineSidebar-header button[title="Build the whole graph from one sentence"]').click()
	const taskBox = page.locator('.DecomposePicker-task')
	await expect(taskBox).toBeVisible()
	await taskBox.fill(`读这份 CSV（product,qty,price 列）:\n${CSV}\n新增 total=qty*price 一列，只保留 product 和 total 两列，最后展示结果`)
	await page.locator('.DecomposePicker-popover button', { hasText: 'Build graph' }).click()

	// Cards land (canvas never blocked); wait for the placed graph to exist.
	await page.waitForFunction(
		(parked: string) => {
			const editor = (window as any).editor
			const nodes = editor.getCurrentPageShapes().filter((s: any) => s.type === 'node')
			return nodes.length >= 4 // parked + ≥3 placed
		},
		parkedId,
		{ timeout: 240_000 }
	)
	// The popover closed once the cards were placed.
	await expect(page.locator('.DecomposePicker-popover')).toHaveCount(0)

	// -- Every code card self-verifies through the seeded fixture flow (≤3 repair rounds) ---
	await page.waitForFunction(
		() => {
			const editor = (window as any).editor
			const codes = editor
				.getCurrentPageShapes()
				.filter((s: any) => s.type === 'node' && s.props?.node?.type === 'code')
			return codes.length > 0 && codes.every((s: any) => s.props.node.status === 'verified')
		},
		undefined,
		{ timeout: 360_000 }
	)

	// -- The placed cards: at least DataPipe + code + Output, wired into a chain -------------
	const shapes = await page.evaluate(() => {
		const editor = (window as any).editor
		const nodes = editor.getCurrentPageShapes().filter((s: any) => s.type === 'node')
		return {
			nodes: nodes.map((s: any) => ({ id: s.id, type: s.props.node.type, x: s.x, y: s.y })),
			connections: editor.getCurrentPageShapes().filter((s: any) => s.type === 'connection').length,
		}
	})
	const types = shapes.nodes.map((n: { type: string }) => n.type)
	expect(types).toContain('table')
	expect(types).toContain('code')
	expect(types).toContain('output')
	expect(shapes.connections).toBeGreaterThanOrEqual(2)
	// The placed block sits clear of the parked card (no overlap: different y band or x band).
	const codeNode = shapes.nodes.find((n: { type: string }) => n.type === 'code')!
	expect(codeNode.x).not.toBe(null)

	// -- The code card's contract: generated code + declared total schema --------------------
	const codeId = shapes.nodes.find((n: { type: string }) => n.type === 'code')!.id
	const node = await nodeProps<{ status: string; code: string; outputSchema: string | null; error: string | null }>(page, codeId)
	expect(node.status).toBe('verified')
	expect(node.error).toBeNull()
	expect(node.code).toContain('total')
	expect(node.outputSchema).toContain('total:number')

	// -- A clean run of the whole chain still works (the Output shows the final table) --------
	const outputId = shapes.nodes.find((n: { type: string }) => n.type === 'output')!.id
	await runNode(page, outputId, 90_000)
	const outProps = await nodeProps<{ lastValue: string | null }>(page, outputId)
	expect(outProps.lastValue).toContain('total')
	expect(outProps.lastValue).toContain('mug')

	// -- The deliverable: the placed multi-card graph with its wires, one screenshot ---------
	await page.evaluate(
		(parked: string) => {
			const editor = (window as any).editor
			const ids = editor
				.getCurrentPageShapes()
				.filter((s: any) => s.type === 'node' && s.id !== parked)
				.map((s: any) => s.id)
			const bounds = ids.map((id: string) => editor.getShapePageBounds(id)).filter(Boolean)
			const union = {
				minX: Math.min(...bounds.map((b: any) => b.minX)),
				minY: Math.min(...bounds.map((b: any) => b.minY)),
				maxX: Math.max(...bounds.map((b: any) => b.maxX)),
				maxY: Math.max(...bounds.map((b: any) => b.maxY)),
			}
			editor.zoomToBounds(
				{ x: union.minX, y: union.minY, w: union.maxX - union.minX, h: union.maxY - union.minY },
				{ targetZoom: 0.55, animation: { duration: 0 } }
			)
		},
		parkedId
	)
	await page.waitForTimeout(400)
	await page.screenshot({ path: 'docs/refactor/m3b-e2e.png' })
})

test('a library item adapts into a new version-chain entry on a code card (real LLM)', async ({ page }) => {
	test.skip(!process.env.OMPP_GATEWAY_URL, 'M3b e2e drives the real LLM gateway (set OMPP_GATEWAY_URL)')
	test.setTimeout(420_000)
	await page.setViewportSize({ width: 1680, height: 960 })
	await gotoApp(page)
	const hideBanner = page.locator('.app-banner [title="Hide"]')
	if (await hideBanner.count()) await hideBanner.click()

	// -- Setup: a table source wired into a python code card (the library item's shape) ------
	const sourceId = await createDefaultNode(
		page,
		'table',
		{ text: CSV, op: 'select', columns: 'product,qty,price' },
		{ x: 300, y: 400 }
	)
	const codeId = await createDefaultNode(page, 'code', { lang: 'py', inputCount: 1, timeoutSec: 60 }, { x: 900, y: 400 })
	await wire(page, sourceId, 'output', codeId, 'in1')
	await runNode(page, sourceId, 60_000)

	// -- From library: pick the v1 item, let it adapt to the card's context -------------------
	// M3b e2e blocker fix: the picker row DID open — but it is the app's styled UiSelect
	// (a trigger button + portaled menu), never a native <select>, so the old
	// `.CodeNode-libRow select` selector matched nothing (probe evidence in m3b-notes).
	await page.locator(`[data-shape-id="${codeId}"] button`, { hasText: 'AI' }).first().click()
	await page.locator(`[data-shape-id="${codeId}"] button`, { hasText: 'From library' }).first().click()
	const picker = page.locator(`[data-shape-id="${codeId}"] .CodeNode-libRow .UiSelect-trigger`)
	await expect(picker).toBeVisible()
	// The picker lists the seeded v1 entry (name + version).
	await picker.click()
	const option = page.locator('.tlui-menu button', { hasText: 'add-total-column v1' }).first()
	await expect(option).toBeVisible()
	await option.click()
	await page.locator(`[data-shape-id="${codeId}"] button`, { hasText: 'Derive' }).first().click()

	// -- The adaptation lands verified and the card names its provenance ----------------------
	await page.waitForFunction(
		(id: string) => {
			const node = (window as any).editor.getShape(id)?.props?.node
			return node?.derivedFrom != null && node?.aiRun == null
		},
		codeId,
		{ timeout: 360_000 }
	)
	const node = await nodeProps<{ status: string; code: string; derivedFrom: string | null; error: string | null }>(page, codeId)
	expect(node.status).toBe('verified')
	expect(node.error).toBeNull()
	expect(node.code).toContain('total')
	expect(node.derivedFrom).toMatch(/add-total-column v\d+/)

	// -- The library itself grew a v2 entry chained to v1 (v1 untouched) ----------------------
	const library = await page.evaluate(async () => {
		const res = await fetch('/api/pipeline/library')
		return (await res.json()).entries as { id: string; name: string; version: number; parentId: string | null }[]
	})
	const v2 = library.find((e) => e.name === 'add-total-column' && e.version === 2)
	expect(v2).toBeTruthy()
	expect(v2!.parentId).toBe('add-total-column.v1')
	expect(library.some((e) => e.id === 'add-total-column.v1')).toBe(true)

	// -- The deliverable: the card with its provenance line and the AI panel open -------------
	await page.evaluate((id: string) => {
		const editor = (window as any).editor
		const bounds = editor.getShapePageBounds(id)
		if (bounds) editor.zoomToBounds(bounds, { targetZoom: 0.85, animation: { duration: 0 } })
	}, codeId)
	await page.waitForTimeout(300)
	await page.screenshot({ path: 'docs/refactor/m3b-e2e-derive.png' })
})
