import { expect, test } from '@playwright/test'
import { createDefaultNode, getNodeRun, gotoApp, nodeProps, runNode, wire, zoomToFit } from './helpers'

// M1 acceptance (docs/PLAN-atomic-pipeline.md): read_csv → code (python) → preview_table
// runs as one graph from the browser, with execution on the local machine — python on the
// repo venv worker (/api/exec/python), not Pyodide. The screenshot goes to
// docs/refactor/m1-e2e.png for the review.

const CSV = 'product,qty,price\nmug,3,8.5\nlamp,1,42.0\n'

test('read_csv → code (python) → table view, all local', async ({ page }) => {
	test.setTimeout(120_000)
	await gotoApp(page)

	// 1. "read_csv": a DataPipe reading an inline CSV table.
	const readCsvId = await createDefaultNode(
		page,
		'table',
		{ text: CSV, op: 'select', columns: 'product,qty,price' },
		{ x: 0, y: 0 }
	)
	// 2. "code": a python Code card running on the local venv worker.
	const codeId = await createDefaultNode(
		page,
		'code',
		{ lang: 'py', code: '__df.assign(total=__df["qty"] * __df["price"])', inputCount: 1, timeoutSec: 60 },
		{ x: 460, y: 0 }
	)
	await wire(page, readCsvId, 'output', codeId, 'in1')
	// 3. "preview_table": a Table view card showing the result.
	const viewId = await createDefaultNode(page, 'table_view', {}, { x: 980, y: 0 })
	await wire(page, codeId, 'output', viewId, 'data')

	await zoomToFit(page)
	// Running the last card runs the whole upstream chain (the browser stays the scheduler;
	// the code card's one run is one synchronous call to the server's exec route).
	await runNode(page, viewId, 120_000)

	// The code card ran clean on the machine: no error, result text on the port.
	const code = await nodeProps<{ error: string | null; lastOutputs: string | null; logs: string | null }>(page, codeId)
	expect(code.error).toBeNull()
	expect(code.lastOutputs).toContain('25.5')
	expect(await getNodeRun(page, codeId)).toMatchObject({ status: 'ok' })

	// The preview card parsed the table and shows it.
	const view = await nodeProps<{ error: string | null; lastOutput: string | null; lastInfo: string }>(page, viewId)
	expect(view.error).toBeNull()
	expect(view.lastOutput).toContain('total')
	expect(view.lastOutput).toContain('25.5')
	expect(view.lastInfo).toContain('2 of 2')

	// The deliverable: the whole graph after a successful run. A wider viewport keeps the
	// app's always-docked top-right style panel clear of the Table view card.
	await page.setViewportSize({ width: 1680, height: 900 })
	await zoomToFit(page)
	await page.waitForTimeout(300)
	await page.screenshot({ path: 'docs/refactor/m1-e2e.png' })
})
