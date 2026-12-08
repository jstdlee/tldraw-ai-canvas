import { describe, expect, it } from 'vitest'
import {
	PIPELINE_EXPORT_FORMAT,
	PIPELINE_EXPORT_VERSION,
	exportableNodeProps,
	readPipelineExport,
	validatePipelineExport,
	type PipelineExportFile,
} from '../shared/pipelineExport'

/** A minimal export that exercises the whole contract (code card + atom + wire). */
function sampleFile(): PipelineExportFile {
	return {
		format: PIPELINE_EXPORT_FORMAT,
		version: PIPELINE_EXPORT_VERSION,
		exportedAt: '2026-12-08T00:00:00.000Z',
		nodes: [
			{
				id: 'shape:A',
				type: 'table',
				x: 0,
				y: 0,
				props: { type: 'table', text: 'product,qty\nmug,3', op: 'select', columns: 'product,qty' },
			},
			{
				id: 'shape:B',
				type: 'code',
				x: 420,
				y: 0,
				props: {
					type: 'code',
					lang: 'py',
					code: 'def transform(df):\n    return df\n\noutput = transform(__df)',
					inputCount: 1,
					outputCount: 1,
					inputSchema: 'product:text, qty:number',
					outputSchema: 'product:text, qty:number',
					fixture: 'product,qty\nmug,3\n',
					status: 'verified',
					schemaVersion: 3,
					lastOutputs: '{"out1":"product,qty\\nmug,3\\n"}',
					logs: 'stdout line',
					error: null,
					aiRun: null,
					fixtureResult: '{"ok":true}',
				},
			},
		],
		edges: [{ id: 'shape:W', from: 'shape:A', fromPort: 'output', to: 'shape:B', toPort: 'in1' }],
		variables: [{ name: 'myVar', value: 'product,qty\nmug,3\n' }],
	}
}

describe('exportableNodeProps (what rides along per node)', () => {
	it('keeps the code-card contract fields and strips the volatile run results', () => {
		const node = sampleFile().nodes[1].props
		const exportable = exportableNodeProps(node)
		// The auditable contract survives verbatim.
		expect(exportable.code).toContain('transform(df)')
		expect(exportable.outputSchema).toBe('product:text, qty:number')
		expect(exportable.inputSchema).toBe('product:text, qty:number')
		expect(exportable.fixture).toContain('mug,3')
		expect(exportable.status).toBe('verified')
		expect(exportable.schemaVersion).toBe(3)
		// The volatile results are gone — two exports of the same graph diff clean.
		expect(exportable.lastOutputs).toBeUndefined()
		expect(exportable.logs).toBeUndefined()
		expect(exportable.error).toBeUndefined()
		expect(exportable.aiRun).toBeUndefined()
		expect(exportable.fixtureResult).toBeUndefined()
		expect(exportable.carryOn).toBeUndefined()
	})

	it('leaves ordinary params untouched', () => {
		const exportable = exportableNodeProps(sampleFile().nodes[0].props)
		expect(exportable).toEqual({ type: 'table', text: 'product,qty\nmug,3', op: 'select', columns: 'product,qty' })
	})
})

describe('validatePipelineExport / readPipelineExport (the file is re-readable)', () => {
	it('accepts a well-formed export', () => {
		expect(validatePipelineExport(sampleFile())).toEqual({ ok: true, problems: [] })
		const { file, problems } = readPipelineExport(JSON.stringify(sampleFile()))
		expect(problems).toEqual([])
		expect(file).not.toBeNull()
		// Roundtrip: what is read back equals what went out.
		expect(JSON.parse(JSON.stringify(file))).toEqual(sampleFile())
	})

	it('rejects a wrong format/version and unreferenceable edge endpoints', () => {
		const bad = { ...sampleFile(), format: 'nope', version: 99, edges: [{ id: 'w', from: 'shape:A', fromPort: 'output', to: 'shape:GHOST', toPort: 'in1' }] }
		const verdict = validatePipelineExport(bad)
		expect(verdict.ok).toBe(false)
		expect(verdict.problems).toContain('format must be "ompp-pipeline"')
		expect(verdict.problems).toContain('version must be 1')
		expect(verdict.problems).toContain('edge to unknown node shape:GHOST')
	})

	it('rejects duplicate ids, id-less nodes and non-JSON text', () => {
		const dup = sampleFile()
		dup.nodes.push({ id: 'shape:A', type: 'prompt', x: 0, y: 999, props: { type: 'prompt' } })
		expect(validatePipelineExport(dup).problems).toContain('duplicate node id shape:A')
		const noId = sampleFile()
		;(noId.nodes[0] as Partial<typeof noId.nodes[0]>).id = undefined as unknown as string
		expect(validatePipelineExport(noId).problems).toContain('a node has no id')
		expect(readPipelineExport('{not json').problems[0]).toContain('not JSON')
	})

	it('edges must carry both ports', () => {
		const file = sampleFile()
		delete (file.edges[0] as { toPort?: string }).toPort
		expect(validatePipelineExport(file).problems).toContain('an edge has no ports')
	})
})
