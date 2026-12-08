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
import { currentRunSignal } from '../../execution/executionState'
import { useState } from 'react'
import { T, TldrawUiButton, useEditor } from 'tldraw'
import { apiGenerateText } from '../../api/pipelineApi'
import { extractCode } from '../../codeRunner'
import { CodeArea, TextAreaField } from '../../editors/CodeArea'
import { runCodeLocal, runPythonLocal } from '../../localRunner'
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
})

const CODE_HEIGHT_PX = 200
const AI_HEIGHT_PX = 120
const RESULT_HEIGHT_PX = 100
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
	resultKeys = ['lastOutputs', 'logs', 'error'] as const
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
		return (
			getNodeRowHeightPx(shape.props.fontSize) * (portRows + 6) +
			CODE_HEIGHT_PX +
			(node.showAI ? AI_HEIGHT_PX : 0) +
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
				(n) => ({ ...n, error: err.message, logs: err.logs?.join('\n') || null }),
				false
			)
			// RULES: report failure by throwing; the stored error keeps the card's own result box.
			throw new Error(err.message)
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
	const set = (patch: Partial<CodeNode>, outOfDate = true) =>
		updateNode<CodeNode>(editor, shape, (n) => ({ ...n, ...patch }), outOfDate)
	const codeWired = useInputConnected(shape.id, 'field:code')
	const inCount = clampCodeCount(node.inputCount)
	const outCount = clampCodeCount(node.outputCount)
	const inNames = codeInputNames(inCount, node.inputNames)
	const outNames = codeOutputNames(outCount, node.outputNames)
	const portRows = Math.max(inCount, outCount - 1, 1)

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

	const aiWrite = async () => {
		if (!node.request.trim()) return
		setBusy('Writing code…')
		try {
			const python = node.lang === 'py'
			const { text } = await apiGenerateText({
				system: python
					? 'You write Python for a node in a visual workflow. ' +
						`Read strings from inputs["${inNames.join('"], inputs["')}"]. ` +
						`Assign ${outNames.join(', ')}. ` +
						'print() is the log. No imports. Return only the code in one ```py block.'
					: 'You write one self-contained TypeScript function for a node in a visual workflow. ' +
						`Signature: export default async function run({ ${inNames.join(', ')} }: Record<string, string>) . ` +
						'Inputs are strings (may be null; images are URLs or data URLs; JSON arrives as text). ' +
						(outCount > 1
							? `Return an object with keys ${outNames.join(', ')}. `
							: 'Return one value (string, number or JSON-serialisable object). ') +
						'No imports. fetch() is available. Return only the code in one ```ts block.',
				prompt: `Task: ${node.request}\n\nCurrent code (change it as needed):\n${node.code}`,
				input: undefined,
				temperature: 0.2,
			})
			set({ code: extractCode(text), lang: python ? 'py' : 'ts' })
		} catch (e) {
			set({ error: (e as Error).message }, false)
		} finally {
			setBusy(null)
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
						set(patch)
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
				<div className="NodeField-block" style={{ height: AI_HEIGHT_PX }}>
					<TextAreaField
						title="Code request"
						height={72}
						placeholder="Describe what the code should do, e.g. parse the CSV in a and return the average of column 2"
						value={node.request}
						onChange={(request) => set({ request }, false)}
					/>
					<div className="CodeNode-aiButtons">
						<TldrawUiButton type="primary" disabled={!!busy || !node.request.trim()} onPointerDown={stopEvent} onClick={aiWrite}>
							Write code
						</TldrawUiButton>
						<TldrawUiButton type="normal" disabled={!!busy} onPointerDown={stopEvent} onClick={aiExplain}>
							Explain
						</TldrawUiButton>
						{busy && <span className="NodeStatus">{busy}</span>}
					</div>
				</div>
			)}
			<WireFieldHeader shapeId={shape.id} fieldKey="code" label="Code" />
			{!codeWired && (
				<div className="NodeGrow" style={{ minHeight: CODE_HEIGHT_PX }}>
					<CodeArea value={node.code} lang={node.lang} onChange={(code) => set({ code })} />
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
