import { expect, test } from '@playwright/test'
import { createDefaultNode, gotoApp, nodeProps, runNode, setNodeProps, wire, zoomToFit } from './helpers'

// M2 acceptance (docs/PLAN-atomic-pipeline.md): the Code card's three-state lifecycle
// (ghost / verified / stale), the fixture mini-test (structured mismatch display), and the
// wire schema guard refusing a mismatched connection with a reason — all in one screenshot
// at docs/refactor/m2-e2e.png.

const CSV_A = 'product,qty,price\nmug,3,8.5\nlamp,1,42.0\n'

/** Drag a real wire from a card's header output port onto another card's first input port
 * (in1) and hold it there (mouse still down). The source hover goes through Playwright's
 * own actionability (`hover()`) — a bare coordinate move to a pre-read point is flaky for
 * port dots (see if-port-drag.spec.ts). */
async function dragWireOnto(page: import('@playwright/test').Page, fromId: string, toId: string) {
	await zoomToFit(page)
	const fromPort = page.locator(`[data-shape-id="${fromId}"] .NodeShape-heading .Port`)
	await fromPort.hover()
	await page.mouse.down()
	const toPort = page.locator(`[data-shape-id="${toId}"] .Port_end`).first()
	const box = (await toPort.boundingBox())!
	// Move in steps so the drag state machine sees real movement, ending on the guarded port.
	await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 12 })
	await page.waitForTimeout(250)
}

/** Whether any wire's input end is bound to this node (i.e. the connection was accepted). */
async function hasIncomingWire(page: import('@playwright/test').Page, shapeId: string): Promise<boolean> {
	return page.evaluate((id: string) => {
		const editor = (window as any).editor
		return editor
			.getBindingsToShape(id, 'connection')
			.some((b: any) => b.props.terminal === 'end')
	}, shapeId)
}

test('code cards show ghost/verified/stale, the fixture test reports mismatches, and a schema-mismatched wire is refused', async ({ page }) => {
	test.setTimeout(180_000)
	await gotoApp(page)
	// The "No AI models yet" banner sits over the canvas and intercepts port hovers; hide it.
	const hideBanner = page.locator('.app-banner [title="Hide"]')
	if (await hideBanner.count()) await hideBanner.click()

	// -- Setup: a table source and four code cards -------------------------------------------
	const sourceId = await createDefaultNode(
		page,
		'table',
		{ text: CSV_A, op: 'select', columns: 'product,qty,price' },
		{ x: 300, y: 400 }
	)
	// Card P: python, wired to the source — the UPSTREAM whose declared schema changes.
	const codePId = await createDefaultNode(
		page,
		'code',
		{ lang: 'py', code: `__df.assign(total=__df['qty'] * __df['price'])`, inputCount: 1, timeoutSec: 60 },
		{ x: 770, y: 400 }
	)
	// Card A: python, downstream of P — the card the stale story happens to.
	const codeAId = await createDefaultNode(
		page,
		'code',
		{ lang: 'py', code: `__df.assign(doubled=__df['total'] * 2)`, inputCount: 1, timeoutSec: 60 },
		{ x: 1240, y: 400 }
	)
	// Card D: declares an input schema the source frame does not satisfy (the guard's target).
	const codeDId = await createDefaultNode(
		page,
		'code',
		{ lang: 'py', code: `__df`, inputCount: 1, inputSchema: 'total:number', timeoutSec: 60 },
		{ x: 1710, y: 400 }
	)
	// Card B: python, wired to P — the card the fixture-failure story happens to.
	const codeBId = await createDefaultNode(
		page,
		'code',
		{ lang: 'py', code: `__df['qty'] + 1`, inputCount: 1, outputNames: ['qty'], timeoutSec: 60 },
		{ x: 770, y: 1180 }
	)
	// Card C: the standalone card the verified story happens to.
	const codeCId = await createDefaultNode(page, 'code', { inputCount: 1, timeoutSec: 60 }, { x: 1240, y: 1180 })

	await wire(page, sourceId, 'output', codePId, 'in1')
	await wire(page, codePId, 'output', codeAId, 'in1')
	await wire(page, codePId, 'output', codeBId, 'in1')

	await zoomToFit(page)

	// -- 1. A fresh card is a ghost -----------------------------------------------------------
	expect((await nodeProps<{ status?: string }>(page, codeAId)).status).toBe('ghost')
	expect((await nodeProps<{ schemaVersion?: number }>(page, codeAId)).schemaVersion).toBe(1)

	// -- 2. A clean run verifies card A (and bootstraps its declared output schema) ------------
	await runNode(page, codeAId, 120_000)
	const afterRun = await nodeProps<{
		status: string
		upstreamKey: string | null
		outputSchema: string | null
		error: string | null
	}>(page, codeAId)
	expect(afterRun.error).toBeNull()
	expect(afterRun.status).toBe('verified')
	expect(afterRun.upstreamKey).toContain('product:text')
	expect(afterRun.outputSchema).toContain('total:number')

	// -- 3. Card C verifies too (no table contract: a clean run is enough) ---------------------
	await runNode(page, codeCId, 60_000)
	expect((await nodeProps<{ status: string }>(page, codeCId)).status).toBe('verified')

	// -- 4. Card B's fixture run fails with a structured mismatch list -------------------------
	// The declared output schema will say "result:number"; the code's actual frame is a single
	// "qty" column — the fixture run must catch that column drift before a real run does.
	// Open the fixture section through the card's own toggle, then declare the output schema
	// in the card's own field: a contract edit → ghost again, schema version bumped.
	await zoomToFit(page)
	await page
		.locator(`[data-shape-id="${codeBId}"] button`, { hasText: /^Fixture/ })
		.first()
		.click()
	await page
		.locator(`[data-shape-id="${codeBId}"] input.CodeNode-schema`)
		.nth(1)
		.fill('result:number')
	const afterEdit = await nodeProps<{ status: string; schemaVersion: number }>(page, codeBId)
	expect(afterEdit.status).toBe('ghost')
	expect(afterEdit.schemaVersion).toBeGreaterThanOrEqual(2)
	// Run the fixture for real, through the card's own "Run fixture" button.
	const fixtureButton = page
		.locator(`[data-shape-id="${codeBId}"] button`, { hasText: 'Run fixture' })
		.first()
	await fixtureButton.click()
	await page.waitForFunction(
		(id: string) => Boolean((window as any).editor.getShape(id)?.props?.node?.fixtureResult),
		codeBId,
		{ timeout: 60_000 }
	)
	const fixtureB = JSON.parse((await nodeProps<{ fixtureResult: string }>(page, codeBId)).fixtureResult) as {
		ok: boolean
		mismatches?: { kind: string; column: string }[]
	}
	expect(fixtureB.ok).toBe(false)
	expect(fixtureB.mismatches).toEqual([
		{ kind: 'missing', column: 'result' },
		{ kind: 'extra', column: 'qty' },
	])
	// A failed fixture run leaves the card a draft — it never claims verified on a failure.
	expect((await nodeProps<{ status: string }>(page, codeBId)).status).toBe('ghost')

	// Fix the code and its declared schema together, run the fixture again: pass → verified.
	await setNodeProps(page, codeBId, {
		code: `__df.assign(result=__df['qty'] + 1)`,
		outputSchema: 'product:text, qty:number, price:number, total:number, result:number',
	})
	await fixtureButton.click()
	await page.waitForFunction(
		(id: string) => {
			const node = (window as any).editor.getShape(id)?.props?.node
			return node?.fixtureResult ? JSON.parse(node.fixtureResult).ok === true : false
		},
		codeBId,
		{ timeout: 60_000 }
	)
	expect((await nodeProps<{ status: string }>(page, codeBId)).status).toBe('verified')

	// -- 5. The upstream's declared schema changes → card A turns stale immediately ------------
	// Editing (or, in M3, regenerating) card P's contract is a schema change on the wire: A
	// stays verified-but-stale until it re-runs or the user carries the old results on.
	const oldSchema = (await nodeProps<{ outputSchema: string | null }>(page, codePId)).outputSchema!
	await setNodeProps(page, codePId, { outputSchema: oldSchema.replace('total:number', 'grand_total:number') })
	const staleDisplay = await page.evaluate(async (id: string) => {
		// @ts-expect-error dynamic import of an app source file, only resolvable at runtime
		const { displayStatus } = await import('/shared/codeStatus.ts')
		const editor = (window as any).editor
		// @ts-expect-error see above
		const { upstreamKeyForNode } = await import('/client/pipeline/schemaGuard.ts')
		const node = editor.getShape(id).props.node
		return displayStatus(node.status, {
			currentUpstreamKey: upstreamKeyForNode(editor, id),
			verifiedUpstreamKey: node.upstreamKey,
			carryOn: node.carryOn,
		})
	}, codeAId)
	expect(staleDisplay).toBe('stale')

	// -- 6. The wire schema guard refuses a mismatched connection -------------------------------
	// A real drag from the source's output port onto card D's in1 (which declares
	// "total:number" the source frame does not have): the binding must not be created.
	await dragWireOnto(page, sourceId, codeDId)
	// Mid-drag, over the guarded port: the port says why it refuses.
	const blockedReason = page.locator(`[data-shape-id="${codeDId}"] .Port-blockedReason`)
	await expect(blockedReason).toBeVisible()
	await expect(blockedReason).toContainText('total')
	await page.mouse.up()
	// The drop was refused: no wire reaches card D, and a toast explains why.
	await page.waitForTimeout(400)
	expect(await hasIncomingWire(page, codeDId)).toBe(false)
	await expect(page.locator('.tlui-toast__title', { hasText: 'Connection refused' })).toBeVisible()

	// -- 7. The deliverable: three states + one refused wire in one screenshot -----------------
	// Close the node picker the first refused drop left open, frame the cards at a readable
	// zoom, then redo the blocked drag and hold it mid-air over the guarded port while the
	// screenshot is taken — the refusal reason is on the port, the three badges on the cards.
	await page.setViewportSize({ width: 1680, height: 960 })
	await page.keyboard.press('Escape')
	await page.waitForTimeout(200)
	await page.evaluate((ids: string[]) => {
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
			{ targetZoom: Math.min(0.6, editor.getZoomLevel()), animation: { duration: 0 } }
		)
	}, [sourceId, codePId, codeAId, codeBId, codeCId, codeDId])
	await page.waitForTimeout(300)
	await dragWireOnto(page, sourceId, codeDId)
	await expect(blockedReason).toBeVisible()
	await page.screenshot({ path: 'docs/refactor/m2-e2e.png' })
	await page.mouse.up()
	await page.waitForTimeout(400)
	expect(await hasIncomingWire(page, codeDId)).toBe(false)

	// And the stored status machine holds end to end across the four cards.
	const statuses = await page.evaluate(
		(ids: string[]) => ids.map((id) => (window as any).editor.getShape(id).props.node.status),
		[codeAId, codeBId, codeCId, codeDId]
	)
	// A: verified (stale is derived on top of it), B/C: verified, D: ghost (never ran).
	expect(statuses[0]).toBe('verified')
	expect(statuses[1]).toBe('verified')
	expect(statuses[2]).toBe('verified')
	expect(statuses[3]).toBe('ghost')
})
