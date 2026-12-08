import { categoryOf } from '../../../../shared/nodeGroups'
import {
	clampCodeCount,
	codeInputId,
	codeInputNames,
	codeOutputId,
	codeOutputNames,
	MAX_CODE_PORTS,
} from '../../../../shared/codePorts'
import { DEFAULT_PYTHON } from '../../../../shared/pythonSource'
import { clampCodeTimeoutSec, CODE_DEFAULT_TIMEOUT_SEC, CODE_MAX_TIMEOUT_SEC } from '../../../../shared/codeRun'
import { isAbortError } from '../../../../shared/abort'
import {
	nextSchemaVersion,
	statusAfterEdit,
	statusAfterFixtureFailure,
	statusAfterPass,
	displayStatus,
} from '../../../../shared/codeStatus'
import {
	compareSchemas,
	formatSchemaText,
	inferTableSchema,
	parseSchemaText,
	type SchemaMismatch,
} from '../../../../shared/frameSchema'
import { currentRunSignal } from '../../execution/executionState'
import { CODEGEN_MAX_REPAIR_ROUNDS, type PipelineCodegenLang } from '../../../../shared/pipelineCodegen'
import { useState } from 'react'
import classNames from 'classnames'
import { T, TldrawUiButton, useEditor, useValue } from 'tldraw'
import {
	apiGenerateText,
	apiPipelineCodegen,
	apiPipelineLibraryDerive,
	apiPipelineLibraryList,
	apiPipelineLibraryNominate,
} from '../../api/pipelineApi'
import type { PipelineLibraryList, PipelineLibraryListItem } from '../../../../shared/pipelineCodegen'
import { describeCanvasNode } from '../../aiContext'
import { CodeArea, TextAreaField } from '../../editors/CodeArea'
import { runCodeLocal, runPythonLocal } from '../../localRunner'
import { fixtureSampleForNode, upstreamKeyForNode } from '../../schemaGuard'
import { NumberIcon } from '../../components/icons/NumberIcon'
import { getNodeRowHeightPx, NODE_HEADER_HEIGHT_PX, NODE_ROW_HEADER_GAP_PX } from '../../constants'
import { Port } from '../../ports/Port'
import { ShapePort } from '../../ports/Port'
import { useFieldPortAnchor } from '../../ports/useFieldPortAnchor'
import { NodeShape } from '../NodeShapeUtil'
import { IconSparkle, UiButton, UiNumberInput, UiTextInput } from '../../../ui'
import { PortRow, stopEvent, NodeSelect, NodeTextResult, WireField, WireFieldHeader, useInputConnected } from './fields'
import {
	areAnyInputsOutOfDate,
	coerceToText,
	ExecutionResult,
	getInput,
	InfoValues,
	InputValues,
	NodeComponentProps,
	NodeDefinition,
	NodeRow,
	STOP_EXECUTION,
	updateNode,
} from './shared'

/**
 * A node that runs your own TypeScript / JavaScript / Python function.
 * The number of inputs and outputs (1–20 each) and their names are set on the
 * card; the names become the variables the code reads and returns.
 */
export type CodeNode = T.TypeOf<typeof CodeNode>
export const CodeNode = T.object({
	type: T.literal('code'),
	lang: T.string,
	code: T.string,
	inputCount: T.number,
	outputCount: T.number,
	inputNames: T.arrayOf(T.string).optional(),
	outputNames: T.arrayOf(T.string).optional(),
	// WP45: seconds before a run is stopped. Optional: an old saved card runs with the default.
	timeoutSec: T.number.optional(),
	request: T.string,
	description: T.string.nullable(),
	showAI: T.boolean,
	lastOutputs: T.string.nullable(),
	logs: T.string.nullable(),
	error: T.string.nullable(),
	// --- M2 (atomic-pipeline): three-state lifecycle + fixture mini-test + declared schemas.
	// Every field is optional: a saved canvas from before M2 must keep validating as-is.
	/** 'ghost' (draft, not verified) | 'verified' (fixture/contract held on a run) | undefined (treated as ghost). 'stale' is derived, never stored. */
	status: T.string.optional(),
	/** +1 on every code/schema edit; the contract is a new one each time. */
	schemaVersion: T.number.optional(),
	/** The upstream frame-schema key at the last verified run; compared live for staleness. */
	upstreamKey: T.string.nullable().optional(),
	/** Declared output frame schema, "name:type, …" (the fixture run compares against it). */
	outputSchema: T.string.nullable().optional(),
	/** Declared input column constraints for in1, "name:type, …" (the wire guard checks it). */
	inputSchema: T.string.nullable().optional(),
	/** Fixture sample: the table text fed to in1 by a fixture run. */
	fixture: T.string.nullable().optional(),
	/** Structured fixture outcome: JSON {ok, mismatches?, error?}. */
	fixtureResult: T.string.nullable().optional(),
	/** Whether the fixture section is open on the card. */
	showFixture: T.boolean.optional(),
	/** The user confirmed to carry on the stale results without a rerun (inline button). */
	carryOn: T.boolean.optional(),
	// --- M3a (atomic-pipeline): the AI generate channel. ---
	/** Live AI generation phase, JSON { phase: 'generating' | … }: shown on the card, cleared when the flow ends. */
	aiRun: T.string.nullable().optional(),
	// --- M3b (atomic-pipeline): the library derive scene. ---
	/** Whether the library picker row is open under the AI buttons. */
	showLibrary: T.boolean.optional(),
	/** Where the card's code came from, e.g. "add-total-column v2" (the library version chain). */
	derivedFrom: T.string.nullable().optional(),
	// --- M4 (promotion): how many nomination rows the library block currently shows
	// (the card's height budget is fixed-px; the fetch result is not a shape prop, so
	// the row count is cached here exactly the way showLibrary/derivedFrom are). ---
	promoRows: T.number.optional(),
})

const CODE_HEIGHT_PX = 200
const AI_HEIGHT_PX = 120
// M3b: the library picker row (one select + one button) and the derived-from line.
const LIBRARY_ROW_PX = 40
const DERIVED_ROW_PX = 22
// M4: the promotion-nomination area at the top of the library block (a title line
// + one row per nominated entry, shown only when nominations exist).
const PROMO_TITLE_PX = 18
const PROMO_ROW_PX = 24
/** The promotion area's pixel height for a given nomination-row count (0 rows → 0px). */
function promoHeightPx(rows: number): number {
	return rows > 0 ? PROMO_TITLE_PX + rows * PROMO_ROW_PX + 4 : 0
}
/** "v1 → v3" for a chain, "v2" alone for an original (the nomination row's chain text). */
function versionChainText(entry: PipelineLibraryListItem, all: PipelineLibraryListItem[]): string {
	const family = all.filter((e) => e.name === entry.name).map((e) => e.version)
	const min = family.length ? Math.min(...family) : entry.version
	return min < entry.version ? `v${min} → v${entry.version}` : `v${entry.version}`
}
const RESULT_HEIGHT_PX = 100
// M2 fixture section: the sample textarea, and the box that shows the structured result.
const FIXTURE_HEIGHT_PX = 72
const FIXTURE_RESULT_HEIGHT_PX = 88
const CODE_INPUT_SCHEMA_HINT = 'Column constraints for the first input, "name:type, …". A wire whose source frame lacks these columns is refused.'
const CODE_OUTPUT_SCHEMA_HINT = 'The frame schema the code promises, "name:type, …". The fixture run compares against it.'
const BASE_Y = NODE_HEADER_HEIGHT_PX + NODE_ROW_HEADER_GAP_PX

const inputId = codeInputId
const outputId = codeOutputId

export const DEFAULT_CODE = `// Read the inputs by name (they match the port names on the card).
// Return one value, or { output, out2, … } when the node has several outputs.
export default async function run({ a, b }: Record<string, string>) {
  const words = (a ?? '').split(/\\s+/).filter(Boolean)
  console.log('words:', words.length)
  return words.map((w) => w[0].toUpperCase() + w.slice(1)).join(' ')
}
`

export class CodeNodeDefinition extends NodeDefinition<CodeNode> {
	static type = 'code'
	static validator = CodeNode
	title = 'Code'
	heading = 'Code'
	icon = <NumberIcon />
	category = categoryOf('code')
	override showsOutput = true
	// fixtureResult joins the run-result fields: it is an outcome, not a setting, so it must
	// not take part in the input-hash run cache (ExecutionGraph's cacheHashFor excludes these).
	// aiRun (M3a) is the same kind of field: a live flow indicator, never a cache key input.
	resultKeys = ['lastOutputs', 'logs', 'error', 'fixtureResult', 'aiRun'] as const
	getDefault(): CodeNode {
		return {
			type: 'code',
			lang: 'ts',
			code: DEFAULT_CODE,
			inputCount: 2,
			outputCount: 1,
			timeoutSec: CODE_DEFAULT_TIMEOUT_SEC,
			request: '',
			description: null,
			showAI: false,
			lastOutputs: null,
			logs: null,
			error: null,
			// M2: a fresh card is a draft until a fixture run or a real run verifies it.
			status: 'ghost',
			schemaVersion: 1,
			upstreamKey: null,
			outputSchema: null,
			inputSchema: null,
			fixture: null,
			fixtureResult: null,
			showFixture: false,
			carryOn: false,
			aiRun: null,
			showLibrary: false,
			derivedFrom: null,
			promoRows: 0,
		}
	}
	override getWidthPx() {
		return 380
	}
	private inCount(node: CodeNode) {
		return clampCodeCount(node.inputCount)
	}
	private outCount(node: CodeNode) {
		return clampCodeCount(node.outputCount)
	}
	getBodyHeightPx(shape: NodeShape, node: CodeNode) {
		const portRows = Math.max(this.inCount(node), this.outCount(node) - 1, 1)
		// +4 rows (WP17): lang/inputCount/outputCount split off the AI-toggle row onto their
		// own, plus a label row for the code field itself. +1 (WP45): Timeout.
		// +1 (M2): the status row (three-state badge, version, fixture buttons).
		// +2 rows + textarea + result (M2): the open fixture section (sample, both declared
		// schemas, and — whenever one exists — the structured fixture outcome box).
		const fixtureRows = node.showFixture ? 2 : 0
		return (
			getNodeRowHeightPx(shape.props.fontSize) * (portRows + 7 + fixtureRows) +
			CODE_HEIGHT_PX +
			// M3b: the open library row and the derived-from line add their own heights.
			// M4: the promotion-nomination area (only when it has something to show) too.
			(node.showAI
				? AI_HEIGHT_PX +
					(node.showLibrary ? LIBRARY_ROW_PX + promoHeightPx(node.promoRows ?? 0) : 0) +
					(node.derivedFrom ? DERIVED_ROW_PX : 0)
				: 0) +
			(node.showFixture ? FIXTURE_HEIGHT_PX : 0) +
			(node.fixtureResult ? FIXTURE_RESULT_HEIGHT_PX : 0) +
			RESULT_HEIGHT_PX
		)
	}
	getPorts(shape: NodeShape, node: CodeNode): Record<string, ShapePort> {
		const rowPx = getNodeRowHeightPx(shape.props.fontSize)
		const ports: Record<string, ShapePort> = {}
		for (let i = 0; i < this.inCount(node); i++) {
			const id = inputId(i)
			ports[id] = { id, x: 0, y: BASE_Y + rowPx * (i + 0.5), terminal: 'end', dataType: 'any' }
		}
		for (let i = 0; i < this.outCount(node); i++) {
			const id = outputId(i)
			ports[id] =
				i === 0
					? { id, x: this.getWidthPx(), y: NODE_HEADER_HEIGHT_PX / 2, terminal: 'start', dataType: 'any' }
					: { id, x: this.getWidthPx(), y: BASE_Y + rowPx * (i - 0.5), terminal: 'start', dataType: 'any' }
		}
		return ports
	}
	async execute(shape: NodeShape, node: CodeNode, inputs: InputValues): Promise<ExecutionResult> {
		const inCount = this.inCount(node)
		const outCount = this.outCount(node)
		const inNames = codeInputNames(inCount, node.inputNames)
		const outNames = codeOutputNames(outCount, node.outputNames)
		const args: Record<string, string | null> = {}
		for (let i = 0; i < inCount; i++) {
			const v = getInput(inputs, inputId(i))
			args[inNames[i]] = v == null ? null : coerceToText(v)
		}
		const portIds = Array.from({ length: outCount }, (_, i) => outputId(i))
		// WP45: the card's own time limit, and Stop ends the run at once (it used to wait for a
		// fixed 15 s / 120 s limit).
		const runOptions = { timeoutMs: clampCodeTimeoutSec(node.timeoutSec) * 1000, signal: currentRunSignal(this.editor) }
		try {
			// M1 (seam S3/S4): a Code card runs on the local machine — python on the
			// repo venv, js/ts on the moejs sidecar — through the server's exec
			// routes (client/pipeline/localRunner.ts). The browser runners
			// (codeRunner.ts / pythonRunner.ts) stay for everything else.
			const { outputs, logs } =
				node.lang === 'py'
					? await runPythonLocal(node.code, args, outNames, runOptions)
					: await runCodeLocal(node.code, node.lang === 'ts' ? 'ts' : 'js', args, outNames, runOptions)
			// Runners key results by output NAME; map them back onto stable port ids.
			const byPort = Object.fromEntries(portIds.map((id, i) => [id, outputs[outNames[i]] ?? null]))
			if (portIds.every((id) => byPort[id] == null)) {
				// Nothing came out at all: say so, instead of a red badge with no message.
				throw Object.assign(
					new Error(
						node.lang === 'py'
							? `The code set no output. Assign a value to ${outNames.join(' / ')}.`
							: `The code returned nothing. Return a value${outCount > 1 ? `, or { ${outNames.join(', ')} }` : ''}.`
					),
					{ logs }
				)
			}
			updateNode<CodeNode>(this.editor, shape, (n) => ({
				...n,
				...this.runFields(node, byPort[outputId(0)], shape.id),
				lastOutputs: JSON.stringify(byPort),
				logs: logs.join('\n') || null,
				error: null,
			}))
			return Object.fromEntries(portIds.map((id) => [id, byPort[id] ?? STOP_EXECUTION]))
		} catch (e) {
			const err = e as Error & { logs?: string[] }
			if (isAbortError(e)) {
				updateNode<CodeNode>(this.editor, shape, (n) => ({ ...n, error: null }), false)
				throw e
			}
			updateNode<CodeNode>(
				this.editor,
				shape,
				(n) => ({ ...n, error: err.message, logs: err.logs?.join('\n') || null, status: statusAfterFixtureFailure(n.status) }),
				false
			)
			// RULES: report failure by throwing; the stored error keeps the card's own result box.
			throw new Error(err.message)
		}
	}

	/**
	 * M2 lifecycle, run side: the fields a clean run writes. A clean run verifies the card.
	 * The actual output frame schema (columns + inferred types, from the returned table
	 * text) is checked against the declared output schema when one exists — a drift drops
	 * the card back to ghost with the structured mismatch list — and passes bootstrap the
	 * declaration when there wasn't one. The upstream schema key (via
	 * `upstreamKeyForNode`, the same function the badge and the run cache read later) is
	 * recorded so a later upstream change can show the card stale without a rerun ever
	 * being silent. Applied inside execute's single node update: a second updateShape would
	 * read a stale shape snapshot and clobber this one.
	 */
	private runFields(node: CodeNode, outText: string | null, shapeId: NodeShape['id']): Partial<CodeNode> {
		const actual = inferTableSchema(outText)
		const declared = parseSchemaText(node.outputSchema)
		const mismatches = declared && actual ? compareSchemas(declared, actual) : []
		return {
			status: mismatches.length ? statusAfterFixtureFailure(node.status) : statusAfterPass(node.status),
			upstreamKey: upstreamKeyForNode(this.editor, shapeId),
			carryOn: false,
			outputSchema: !node.outputSchema?.trim() && actual ? formatSchemaText(actual) : node.outputSchema,
			fixtureResult: mismatches.length ? JSON.stringify({ ok: false, mismatches }) : null,
		}
	}
	getOutputInfo(shape: NodeShape, node: CodeNode, inputs: InfoValues): InfoValues {
		const last = node.lastOutputs ? (JSON.parse(node.lastOutputs) as Record<string, string | null>) : {}
		const isOutOfDate = areAnyInputsOutOfDate(inputs) || shape.props.isOutOfDate
		const outCount = this.outCount(node)
		return Object.fromEntries(
			Array.from({ length: outCount }, (_, i) => {
				const id = outputId(i)
				return [id, { value: last[id] ?? null, isOutOfDate, dataType: 'any' as const }]
			})
		)
	}
	Component = CodeNodeComponent
}

/** Anchors a dynamically-numbered dedicated port (CodeNode's per-index in/out ports) to its
 * own row, same idea as `useFieldPortAnchor` but for a port id that isn't a field key. */
function CodePortAnchor({
	shapeId,
	portId,
	className,
	children,
}: {
	shapeId: NodeShape['id']
	portId: string
	className?: string
	children: React.ReactNode
}) {
	const ref = useFieldPortAnchor<HTMLDivElement>(shapeId, portId)
	return (
		<div ref={ref} className={className}>
			{children}
		</div>
	)
}

function CodeNodeComponent({ shape, node }: NodeComponentProps<CodeNode>) {
	const editor = useEditor()
	const [busy, setBusy] = useState<string | null>(null)
	// M3a: every update reads the node from the editor FRESH. The AI generate flow chains
	// several updates in one async run (land code → fixture run → clear the phase), and an
	// update built on the render-time snapshot would clobber the previous step's write.
	const applyNode = (update: (n: CodeNode) => Partial<CodeNode>, outOfDate = true) => {
		const fresh = editor.getShape(shape.id)
		if (!fresh || !editor.isShapeOfType<NodeShape>(fresh, 'node')) return
		const current = (fresh.props.node as unknown) as CodeNode
		editor.updateShape({
			id: shape.id,
			type: fresh.type,
			props: { node: { ...current, ...update(current) }, isOutOfDate: outOfDate },
		})
	}
	const set = (patch: Partial<CodeNode>, outOfDate = true) => applyNode(() => patch, outOfDate)
	// M2: an edit to the code or a declared schema is a new contract — the card goes back to
	// a draft (ghost), its schema version bumps, any stale-carry-on is forgotten.
	const setContract = (patch: Partial<CodeNode>) =>
		applyNode((n) => ({
			...patch,
			status: statusAfterEdit(n.status),
			schemaVersion: nextSchemaVersion(n.schemaVersion),
			carryOn: false,
			fixtureResult: null,
		}))
	const codeWired = useInputConnected(shape.id, 'field:code')
	const inCount = clampCodeCount(node.inputCount)
	const outCount = clampCodeCount(node.outputCount)
	const inNames = codeInputNames(inCount, node.inputNames)
	const outNames = codeOutputNames(outCount, node.outputNames)
	const portRows = Math.max(inCount, outCount - 1, 1)

	// M2 three-state badge: staleness is derived live from the wired inputs' current frame
	// schemas vs the key recorded at the last verified run.
	const currentUpstreamKey = useValue('code upstream key', () => upstreamKeyForNode(editor, shape.id), [editor, shape.id])
	const display = displayStatus(node.status, {
		currentUpstreamKey,
		verifiedUpstreamKey: node.upstreamKey,
		carryOn: node.carryOn,
	})
	const statusLabel = display === 'verified' ? 'verified' : display === 'stale' ? 'stale' : display === 'carried' ? 'stale · carried on' : 'ghost'

	// M2 fixture mini-test: run the card against its (or the upstream's) sample on the local
	// machine, then compare the result against the declared output schema, column by column.
	// M3a: the core takes the node to run (the AI generate flow re-reads the shape after it
	// lands the generated code — the render closure's `node` is stale by then); the card's
	// own button reads the CURRENT shape through it.
	const runFixtureCore = async (target: CodeNode) => {
		setBusy('Running fixture…')
		try {
			const inCount = clampCodeCount(target.inputCount)
			const outCount = clampCodeCount(target.outputCount)
			const inNames = codeInputNames(inCount, target.inputNames)
			const outNames = codeOutputNames(outCount, target.outputNames)
			const sample = target.fixture?.trim() ? target.fixture.trim() : fixtureSampleForNode(editor, shape.id)
			if (!sample) {
				throw new Error('No fixture sample: wire a table upstream (and run it) or paste rows into the fixture box.')
			}
			const args: Record<string, string | null> = {}
			for (let i = 0; i < inCount; i++) args[inNames[i]] = i === 0 ? sample : null
			const runOptions = { timeoutMs: clampCodeTimeoutSec(target.timeoutSec) * 1000 }
			const { outputs } =
				target.lang === 'py'
					? await runPythonLocal(target.code, args, outNames, runOptions)
					: await runCodeLocal(target.code, target.lang === 'ts' ? 'ts' : 'js', args, outNames, runOptions)
			const outText = outputs[outNames[0]] ?? null
			const actual = inferTableSchema(outText)
			const declared = parseSchemaText(target.outputSchema)
			let mismatches: SchemaMismatch[] = []
			let error: string | null = null
			if (!actual) {
				error = outText == null ? 'The fixture run produced no output.' : 'The fixture run did not produce a table (no columns to compare).'
			} else if (declared) {
				mismatches = compareSchemas(declared, actual)
			}
			const passed = !error && mismatches.length === 0
			applyNode((n) => ({
				status: passed ? statusAfterPass(n.status) : statusAfterFixtureFailure(n.status),
				upstreamKey: passed ? upstreamKeyForNode(editor, shape.id) : n.upstreamKey,
				outputSchema: !n.outputSchema?.trim() && actual && passed ? formatSchemaText(actual) : n.outputSchema,
				fixtureResult: JSON.stringify(passed ? { ok: true } : { ok: false, mismatches, error }),
				logs: null,
			}))
		} catch (e) {
			const err = e as Error & { logs?: string[] }
			applyNode((n) => ({
				status: statusAfterFixtureFailure(n.status),
				fixtureResult: JSON.stringify({ ok: false, error: err.message }),
			}))
		} finally {
			setBusy(null)
		}
	}
	const readNode = (): CodeNode | null => {
		const fresh = editor.getShape(shape.id)
		return fresh && editor.isShapeOfType<NodeShape>(fresh, 'node') ? ((fresh.props.node as unknown) as CodeNode) : null
	}
	const runFixture = () => {
		const target = readNode() ?? node
		void runFixtureCore(target)
	}

	// The structured fixture outcome, parsed for display.
	let fixture: { ok: boolean; mismatches?: SchemaMismatch[]; error?: string } | null = null
	if (node.fixtureResult) {
		try {
			fixture = JSON.parse(node.fixtureResult) as { ok: boolean; mismatches?: SchemaMismatch[]; error?: string }
		} catch {
			fixture = { ok: false, error: 'unreadable fixture result' }
		}
	}

	// M3a: the live AI generation phase (survives the card scrolling out of view; the flow
	// itself clears it when it lands or fails).
	let aiRunLabel: string | null = null
	if (node.aiRun) {
		try {
			const aiRun = JSON.parse(node.aiRun) as { phase?: string }
			aiRunLabel = aiRun.phase === 'generating' ? 'AI generating…' : aiRun.phase ? `AI ${aiRun.phase}…` : 'AI…'
		} catch {
			aiRunLabel = 'AI…'
		}
	}


	const setInputName = (i: number, name: string) => {
		const next = Array.from({ length: inCount }, (_, j) => node.inputNames?.[j] ?? '')
		next[i] = name
		set({ inputNames: next })
	}
	const setOutputName = (i: number, name: string) => {
		const next = Array.from({ length: outCount }, (_, j) => node.outputNames?.[j] ?? '')
		next[i] = name
		set({ outputNames: next })
	}

	// M3a: the AI button's real channel. One sentence in → the server builds the prompt from
	// a repo template (task + the card's upstream schema context + similar library items),
	// the model answers { code, outputSchema, fixture }, and the flow repairs itself through
	// fixture failures server-side (≤3 rounds). The card shows a live phase (aiRun), never
	// blocks the canvas, and lands the result as a fresh draft — then the M2 fixture
	// mini-test runs automatically: pass → verified; 3 exhausted rounds → the card stays a
	// draft with the LAST mismatch shown for a human.
	const aiGenerate = async () => {
		if (!node.request.trim() || node.aiRun) return
		set({ aiRun: JSON.stringify({ phase: 'generating' }), error: null }, false)
		try {
			// The card's upstream schema context (aiContext's existing gathering + the wired
			// first input's first rows as the fixture seed).
			const ctx = describeCanvasNode(editor, shape)
			const firstSample = Object.values(ctx.inputSamples)[0]
			const sample = fixtureSampleForNode(editor, shape.id, 8) ?? (firstSample == null ? null : String(firstSample))
			const result = await apiPipelineCodegen({
				task: node.request,
				lang: node.lang as PipelineCodegenLang,
				inputNames: inNames,
				outNames,
				inputSchema: node.inputSchema,
				outputSchema: node.outputSchema,
				inputSample: sample,
				currentCode: node.code,
				lastError: ctx.error ?? null,
				nodeId: shape.id,
			})
			if (!result.ok) {
				set({ error: `AI generation failed (${result.phase}): ${result.error}`, aiRun: null }, false)
				return
			}
			// Land the generated contract: a fresh draft (ghost), schema version bumped,
			// carry-on forgotten — exactly a hand edit's effect, then the automatic fixture run.
			setContract({
				code: result.code,
				lang: result.lang,
				outputSchema: result.outputSchema,
				fixture: result.fixture,
			})
			const fresh = readNode()
			if (fresh) await runFixtureCore(fresh)
			if (result.outcome === 'exhausted') {
				set(
					{
						error: `AI could not pass the fixture within ${CODEGEN_MAX_REPAIR_ROUNDS} repair rounds — the last mismatch is on the card; fix it by hand`,
						aiRun: null,
					},
					false
				)
			} else {
				set({ aiRun: null }, false)
			}
		} catch (e) {
			set({ error: (e as Error).message, aiRun: null }, false)
		}
	}

	// M3b: the "derive from library" scene (PLAN AI scene 4). Pick a library entry
	// (the read-only picker lists the chain: name vN), the server injects its
	// code/schema/fixture into a derive prompt, the adapted program runs the SAME
	// generation + fixture + ≤3 repair flow, and a passing adaptation lands as a NEW
	// library entry (version+1, parentId → the old entry, which stays untouched).
	// The card remembers the provenance ("derived from <name> v2") on the card.
	// M4: the same fetch drives the promotion-nomination area (uses ≥ threshold).
	const [libraryData, setLibraryData] = useState<PipelineLibraryList | null>(null)
	const libraryList = libraryData?.entries ?? null
	const promoThreshold = libraryData?.promotionThreshold ?? 3
	const nominations = (libraryList ?? [])
		.filter((item) => (item.uses ?? 0) >= promoThreshold)
		.sort((a, b) => (b.uses ?? 0) - (a.uses ?? 0) || a.name.localeCompare(b.name))
	const [librarySource, setLibrarySource] = useState('')
	const toggleLibrary = () => {
		const next = !node.showLibrary
		set({ showLibrary: next }, false)
		if (next && libraryData === null) {
			void apiPipelineLibraryList()
				.then((data) => {
					setLibraryData(data)
					// The nomination area's row count is part of the card's fixed-px height
					// budget (getBodyHeightPx), so the count is cached on the node (M4).
					const threshold = data.promotionThreshold ?? 3
					const promoRows = data.entries.filter((item) => (item.uses ?? 0) >= threshold).length
					set({ promoRows }, false)
				})
				.catch((e) => set({ error: (e as Error).message }, false))
		}
	}
	// M4: the nomination's human nod — mark the entry a builtin candidate (the real
	// builtin promotion is the manual follow-up the PLAN assigns to a person).
	const markCandidate = async (id: string) => {
		try {
			const result = await apiPipelineLibraryNominate(id)
			if (!result.ok) {
				set({ error: result.error ?? 'nomination failed' }, false)
				return
			}
			setLibraryData((data) =>
				data ? { ...data, entries: data.entries.map((item) => (item.id === id ? { ...item, builtinCandidate: true } : item)) } : data
			)
		} catch (e) {
			set({ error: (e as Error).message }, false)
		}
	}
	const aiDerive = async () => {
		if (!librarySource || node.aiRun) return
		set({ aiRun: JSON.stringify({ phase: 'deriving' }), error: null }, false)
		try {
			// Same card context the Generate button gathers (aiContext + the wired sample).
			const ctx = describeCanvasNode(editor, shape)
			const firstSample = Object.values(ctx.inputSamples)[0]
			const sample = fixtureSampleForNode(editor, shape.id, 8) ?? (firstSample == null ? null : String(firstSample))
			const result = await apiPipelineLibraryDerive({
				// Empty request text → the server's default job: "adapt the item to the
				// card's current upstream and downstream schemas".
				task: node.request.trim() || null,
				source: librarySource,
				lang: node.lang as PipelineCodegenLang,
				inputNames: inNames,
				outNames,
				inputSchema: node.inputSchema,
				outputSchema: node.outputSchema,
				inputSample: sample,
				currentCode: node.code,
				lastError: ctx.error ?? null,
				nodeId: shape.id,
			})
			if (!result.ok) {
				set({ error: `AI derive failed (${result.phase}): ${result.error}`, aiRun: null }, false)
				return
			}
			setContract({
				code: result.code,
				lang: result.lang,
				outputSchema: result.outputSchema,
				fixture: result.fixture,
			})
			const fresh = readNode()
			if (fresh) await runFixtureCore(fresh)
			if (result.outcome === 'exhausted') {
				set(
					{
						error: `AI could not pass the fixture within ${CODEGEN_MAX_REPAIR_ROUNDS} repair rounds — the last mismatch is on the card; fix it by hand`,
						aiRun: null,
						derivedFrom: result.derivedFrom,
					},
					false
				)
			} else {
				set({ aiRun: null, derivedFrom: result.derivedFrom }, false)
			}
		} catch (e) {
			set({ error: (e as Error).message, aiRun: null }, false)
		}
	}

	const aiExplain = async () => {
		setBusy('Explaining…')
		try {
			const { text } = await apiGenerateText({
				prompt: 'Explain what this function does in 2-4 short sentences, then list its inputs and outputs.',
				input: node.code,
				temperature: 0.2,
			})
			set({ description: text }, false)
		} catch (e) {
			set({ error: (e as Error).message }, false)
		} finally {
			setBusy(null)
		}
	}

	let result: string | null = null
	if (node.lastOutputs) {
		const outs = JSON.parse(node.lastOutputs) as Record<string, string | null>
		const ids = Object.keys(outs)
		result = ids.length === 1 ? outs[ids[0]] : ids.map((id) => `${outNames[ids.indexOf(id)] ?? id}: ${outs[id] ?? '—'}`).join('\n')
	}

	return (
		<>
			{Array.from({ length: portRows }, (_, i) => (
				<div key={i} className="CodeNode-portRow">
					{i < inCount ? (
						<CodePortAnchor shapeId={shape.id} portId={inputId(i)} className="CodeNode-portEdit">
							<Port shapeId={shape.id} portId={inputId(i)} />
							<span className="CodeNode-outLabel CodeNode-portName">{inNames[i]}</span>
							<UiTextInput
								className="CodeNode-name"
								title="Variable name for this input"
								value={node.inputNames?.[i] ?? ''}
								placeholder={inNames[i]}
								onChange={(next) => setInputName(i, next)}
							/>
						</CodePortAnchor>
					) : (
						<span className="CodeNode-portEdit" />
					)}
					{i + 1 < outCount && (
						<CodePortAnchor shapeId={shape.id} portId={outputId(i + 1)} className="CodeNode-portEdit CodeNode-portEdit-out">
							<UiTextInput
								className="CodeNode-name"
								title="Key for this output"
								value={node.outputNames?.[i + 1] ?? ''}
								placeholder={outNames[i + 1]}
								onChange={(next) => setOutputName(i + 1, next)}
							/>
							<span className="CodeNode-outLabel CodeNode-portName">{outNames[i + 1]} →</span>
							<Port shapeId={shape.id} portId={outputId(i + 1)} />
						</CodePortAnchor>
					)}
				</div>
			))}
			<WireField shapeId={shape.id} fieldKey="lang" label="Language">
				<NodeSelect
					className="NodeField-select"
					value={node.lang}
					onPointerDown={stopEvent}
					onChange={(e) => {
						const lang = e.target.value
						const patch: Partial<CodeNode> = { lang }
						if (lang === 'py' && node.code === DEFAULT_CODE) patch.code = DEFAULT_PYTHON
						if (lang !== 'py' && node.code === DEFAULT_PYTHON) patch.code = DEFAULT_CODE
						setContract(patch)
					}}
				>
					<option value="ts">TypeScript</option>
					<option value="js">JavaScript</option>
					<option value="py">Python</option>
				</NodeSelect>
			</WireField>
			<WireField shapeId={shape.id} fieldKey="inputCount" label="Inputs" dataType="number">
				<UiNumberInput
					className="CodeNode-count"
					min={1}
					max={MAX_CODE_PORTS}
					value={inCount}
					onChange={(next) => set({ inputCount: Math.max(1, Math.min(MAX_CODE_PORTS, next ?? 1)) })}
				/>
			</WireField>
			<WireField shapeId={shape.id} fieldKey="outputCount" label="Outputs" dataType="number">
				<UiNumberInput
					className="CodeNode-count"
					min={1}
					max={MAX_CODE_PORTS}
					value={outCount}
					onChange={(next) => set({ outputCount: Math.max(1, Math.min(MAX_CODE_PORTS, next ?? 1)) })}
				/>
			</WireField>
			<WireField shapeId={shape.id} fieldKey="timeoutSec" label="Timeout (s)" dataType="number" hint="Stop also ends a run">
				<UiNumberInput
					className="CodeNode-count"
					min={0.1}
					max={CODE_MAX_TIMEOUT_SEC}
					step={1}
					value={clampCodeTimeoutSec(node.timeoutSec)}
					onChange={(next) => set({ timeoutSec: clampCodeTimeoutSec(next) })}
				/>
			</WireField>
			<NodeRow>
				<UiButton
					size="sm"
					variant={node.showAI ? 'primary' : 'low'}
					className="CodeNode-aiToggle"
					icon={<IconSparkle />}
					label="AI"
					title="AI assistant"
					active={node.showAI}
					onClick={() => set({ showAI: !node.showAI }, false)}
				/>
			</NodeRow>
			{node.showAI && (
				<div
					className="NodeField-block"
					style={{
						// M3b e2e: the block must grow with the open library row and the
						// provenance line — getBodyHeightPx reserves their space on the card,
						// but a fixed AI_HEIGHT_PX here clipped .CodeNode-derived to 1px
						// (invisible under the rows painted after this block).
						// M4: the promotion-nomination area (when it has rows) grows it too.
						height:
							AI_HEIGHT_PX +
							(node.showLibrary ? LIBRARY_ROW_PX + promoHeightPx(nominations.length) : 0) +
							(node.derivedFrom ? DERIVED_ROW_PX : 0),
					}}
				>
					<TextAreaField
						title="Code request"
						height={72}
						placeholder="Describe what the code should do, e.g. parse the CSV in a and return the average of column 2"
						value={node.request}
						onChange={(request) => set({ request }, false)}
					/>
					<div className="CodeNode-aiButtons">
						<TldrawUiButton
							type="primary"
							disabled={!!busy || !!node.aiRun || !node.request.trim()}
							onPointerDown={stopEvent}
							onClick={aiGenerate}
						>
							Generate
						</TldrawUiButton>
						<TldrawUiButton
							type="normal"
							disabled={!!busy || !!node.aiRun}
							onPointerDown={stopEvent}
							onClick={toggleLibrary}
						>
							From library
						</TldrawUiButton>
						<TldrawUiButton type="normal" disabled={!!busy} onPointerDown={stopEvent} onClick={aiExplain}>
							Explain
						</TldrawUiButton>
						{busy && <span className="NodeStatus">{busy}</span>}
					</div>
					{node.showLibrary && nominations.length > 0 && (
						// M4: the promotion-nomination area — the library panel's top section,
						// data-driven by the usage record (verified uses ≥ the server's threshold).
						<div className="CodeNode-promo">
							<div className="CodeNode-promoTitle">
								Promotion nominations (used ≥ {promoThreshold}×)
							</div>
							{nominations.map((item) => (
								<div key={item.id} className="CodeNode-promoRow" title={`${item.uses ?? 0} verified uses on record`}>
									<span className="CodeNode-promoName">
										{item.name} · {versionChainText(item, libraryList ?? [])}
									</span>
									<span className="CodeNode-promoUses">{item.uses ?? 0}×</span>
									{item.builtinCandidate ? (
										<span className="CodeNode-promoMark" title="Marked for the manual builtin promotion follow-up">
											builtin candidate
										</span>
									) : (
										<TldrawUiButton type="normal" onPointerDown={stopEvent} onClick={() => void markCandidate(item.id)}>
											Mark builtin candidate
										</TldrawUiButton>
									)}
								</div>
							))}
						</div>
					)}
					{node.showLibrary && (
						<div className="CodeNode-libRow">
							<NodeSelect
								className="NodeField-select"
								value={librarySource}
								onPointerDown={stopEvent}
								onChange={(e) => setLibrarySource(e.target.value)}
							>
								<option value="">Pick a library item…</option>
								{(libraryList ?? []).map((item) => (
									<option key={item.id} value={item.id}>
										{item.name} v{item.version}
									</option>
								))}
							</NodeSelect>
							<TldrawUiButton
								type="primary"
								disabled={!!busy || !!node.aiRun || !librarySource}
								onPointerDown={stopEvent}
								onClick={aiDerive}
							>
								Derive
							</TldrawUiButton>
						</div>
					)}
					{node.derivedFrom && (
						<div className="CodeNode-derived" title="This code was adapted from a library entry (its version chain keeps the source)">
							⤷ derived from {node.derivedFrom}
						</div>
					)}
				</div>
			)}
			{/* M2: the three-state badge row — ghost (draft, dashed) / verified (green) / stale
			    (yellow, upstream schema changed). "Carry on" is the inline stale acknowledgement. */}
			<NodeRow className="CodeNode-statusRow">
				<span
					className={classNames('CodeNode-badge', `CodeNode-badge_${display}`)}
					title={
						display === 'verified'
							? 'The declared contract held on the last fixture run / run'
							: display === 'stale'
								? 'The upstream schemas changed since the last verified run — rerun, or carry the old results on'
								: display === 'carried'
									? 'Stale, but you chose to keep the results without rerunning'
									: 'Draft: not verified since the last edit'
					}
				>
					{statusLabel}
				</span>
				<span className="CodeNode-version" title="Schema version — bumps on every code/schema edit">
					v{node.schemaVersion ?? 1}
				</span>
				<UiButton
					size="sm"
					variant="low"
					label={node.showFixture ? 'Fixture ▴' : 'Fixture ▾'}
					title="Fixture sample and declared schemas"
					onClick={() => set({ showFixture: !node.showFixture }, false)}
				/>
				<UiButton
					size="sm"
					variant="low"
					label="Run fixture"
					title="Run this code on the fixture sample and check it against the declared output schema"
					disabled={!!busy}
					onClick={() => void runFixture()}
				/>
				{display === 'stale' && (
					<UiButton
						size="sm"
						variant="low"
						label="Carry on"
						title="Keep the current results without rerunning (they no longer match the upstream schema)"
						onClick={() => set({ carryOn: true }, false)}
					/>
				)}
				{busy && <span className="NodeStatus">{busy}</span>}
				{aiRunLabel && <span className="NodeStatus">{aiRunLabel}</span>}
			</NodeRow>
			{node.showFixture && (
				<div className="NodeField-block" style={{ height: FIXTURE_HEIGHT_PX }}>
					<TextAreaField
						title="Fixture sample"
						height={44}
						placeholder="Rows fed to the first input, e.g. product,qty,price … (empty: synthesized from the wired upstream)"
						value={node.fixture ?? ''}
						onChange={(fixture) => set({ fixture: fixture || null }, false)}
					/>
				</div>
			)}
			{node.showFixture && (
				<>
					<NodeRow className="CodeNode-schemaRow">
						<span className="NodePortLabel" title={CODE_INPUT_SCHEMA_HINT}>
							Input schema
						</span>
						<UiTextInput
							className="CodeNode-schema"
							title={CODE_INPUT_SCHEMA_HINT}
							placeholder="qty:number, price:number"
							value={node.inputSchema ?? ''}
							onChange={(inputSchema) => setContract({ inputSchema: inputSchema || null })}
						/>
					</NodeRow>
					<NodeRow className="CodeNode-schemaRow">
						<span className="NodePortLabel" title={CODE_OUTPUT_SCHEMA_HINT}>
							Output schema
						</span>
						<UiTextInput
							className="CodeNode-schema"
							title={CODE_OUTPUT_SCHEMA_HINT}
							placeholder="product:text, total:number"
							value={node.outputSchema ?? ''}
							onChange={(outputSchema) => setContract({ outputSchema: outputSchema || null })}
						/>
					</NodeRow>
				</>
			)}
			{fixture && (
				<div className="CodeNode-fixtureResult NodeScroll">
					{fixture.ok ? (
						<span className="CodeNode-fixturePass">✓ fixture passed — output matches the declared schema</span>
					) : (
						<>
							<span className="CodeNode-fixtureFail">fixture failed</span>
							{fixture.error && <span className="CodeNode-fixtureLine CodeNode-fixtureError">{fixture.error}</span>}
							{(fixture.mismatches ?? []).map((m, i) => (
								<span key={i} className="CodeNode-fixtureLine">
									<span className={`CodeNode-fixtureKind CodeNode-fixtureKind_${m.kind}`}>{m.kind}</span>
									{m.kind === 'type'
										? ` ${m.column} (declared ${m.expected}, got ${m.actual})`
										: ` ${m.column}`}
								</span>
							))}
						</>
					)}
				</div>
			)}
			<WireFieldHeader shapeId={shape.id} fieldKey="code" label="Code" />
			{!codeWired && (
				<div className="NodeGrow" style={{ minHeight: CODE_HEIGHT_PX }}>
					<CodeArea value={node.code} lang={node.lang} onChange={(code) => setContract({ code })} />
				</div>
			)}
			<NodeTextResult
				text={[node.logs ? `stdout:\n${node.logs}` : '', result != null ? `Result:\n${result}` : ''].filter(Boolean).join('\n\n') || null}
				error={node.error}
				empty="Run to see stdout and the returned value"
				height={RESULT_HEIGHT_PX}
			/>
		</>
	)
}
