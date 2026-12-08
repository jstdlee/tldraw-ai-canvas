import { expect, test } from '@playwright/test'
import { createDefaultNode, gotoApp, nodeProps, runNode, wire, zoomToFit } from './helpers'

// M3a acceptance (docs/PLAN-atomic-pipeline.md): say one sentence to a code card → the AI
// generates code + a declared output schema + a fixture sample → the fixture mini-test runs
// automatically → verified. The real LLM gateway (OMPP_GATEWAY_URL) is required: without it
// the whole spec skips (every other e2e here stays offline by design).

const CSV = 'product,qty,price\nmug,3,8.5\nlamp,1,42.0\n'

test('one sentence on a code card generates, self-tests and lands verified (real LLM)', async ({ page }) => {
	test.skip(!process.env.OMPP_GATEWAY_URL, 'M3 e2e drives the real LLM gateway (set OMPP_GATEWAY_URL)')
	test.setTimeout(300_000)
	// The styles panel sits over the canvas at the default width and intercepts footer
	// clicks (the M1 pitfall) — go wide from the start.
	await page.setViewportSize({ width: 1680, height: 960 })
	await gotoApp(page)
	// The "No AI models yet" banner sits over the canvas and intercepts clicks; hide it.
	const hideBanner = page.locator('.app-banner [title="Hide"]')
	if (await hideBanner.count()) await hideBanner.click()

	// -- Setup: a table source wired into a fresh python code card ----------------------------
	const sourceId = await createDefaultNode(
		page,
		'table',
		{ text: CSV, op: 'select', columns: 'product,qty,price' },
		{ x: 300, y: 400 }
	)
	const codeId = await createDefaultNode(page, 'code', { lang: 'py', inputCount: 1, timeoutSec: 60 }, { x: 770, y: 400 })
	await wire(page, sourceId, 'output', codeId, 'in1')
	// The upstream must have RUN: its port frame is the context sample (and the fixture) the
	// generation flow tests against — exactly how the card reads its upstream in real use.
	await runNode(page, sourceId, 60_000)
	await zoomToFit(page)
	expect((await nodeProps<{ status?: string }>(page, codeId)).status).toBe('ghost')

	// -- The one sentence → Generate (the card shows a live AI phase, canvas stays interactive)
	await page.locator(`[data-shape-id="${codeId}"] button`, { hasText: 'AI' }).first().click()
	const requestBox = page.locator(`[data-shape-id="${codeId}"] .NodeField-block textarea`).first()
	await requestBox.fill('新增一列 total，等于 qty 乘 price')
	await page.locator(`[data-shape-id="${codeId}"] button`, { hasText: 'Generate' }).first().click()
	// While the flow runs, the card shows its phase — and the canvas is not blocked.
	await expect(page.locator(`[data-shape-id="${codeId}"] .NodeStatus`, { hasText: 'AI' }).first()).toBeVisible()

	// -- The flow lands: the card verifies itself through the automatic fixture mini-test -----
	await page.waitForFunction(
		(id: string) => (window as any).editor.getShape(id)?.props?.node?.status === 'verified',
		codeId,
		{ timeout: 240_000 }
	)
	const node = await nodeProps<{
		code: string
		status: string
		outputSchema: string | null
		fixture: string | null
		fixtureResult: string | null
		error: string | null
		schemaVersion: number
	}>(page, codeId)
	expect(node.error).toBeNull()
	expect(node.code).toContain('total')
	expect(node.outputSchema).toContain('total:number')
	const fixture = JSON.parse(node.fixtureResult ?? '{}') as { ok: boolean; mismatches?: unknown[] }
	expect(fixture.ok).toBe(true)

	// -- A clean run through the card itself still works (the generated code is a real node) --
	await runNode(page, codeId, 60_000)
	expect((await nodeProps<{ status: string }>(page, codeId)).status).toBe('verified')

	// -- The deliverable: generated code + the verified badge in one screenshot ----------------
	await page.setViewportSize({ width: 1680, height: 960 })
	await page.evaluate(
		(ids: string[]) => {
			const editor = (window as any).editor
			const bounds = ids
				.map((id) => editor.getShapePageBounds(id))
				.filter(Boolean)
				.map((b: any) => ({ minX: b.minX, minY: b.minY, maxX: b.maxX, maxY: b.maxY }))
			const union = {
				minX: Math.min(...bounds.map((b) => b.minX)),
				minY: Math.min(...bounds.map((b) => b.minY)),
				maxX: Math.max(...bounds.map((b) => b.maxX)),
				maxY: Math.max(...bounds.map((b) => b.maxY)),
			}
			editor.zoomToBounds(
				{ x: union.minX, y: union.minY, w: union.maxX - union.minX, h: union.maxY - union.minY },
				{ targetZoom: 0.75, animation: { duration: 0 } }
			)
		},
		[sourceId, codeId]
	)
	await page.waitForTimeout(300)
	await page.screenshot({ path: 'docs/refactor/m3-e2e.png' })
})
