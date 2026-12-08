/**
 * M5 (atomic-pipeline): the chart atomic family — `chart_line`, `chart_bar`,
 * `chart_pie` (docs/refactor/atomic-catalog.md's M5 section). Each card promises
 * ONE visual mapping with a converged parameter set (x column, y columns,
 * aggregate, title — plus the table-text fallback), so the chart card's most-used
 * kinds exist as honest ≤6-param atoms.
 *
 * Rendering is deliberately dependency-free: the prepared data
 * (shared/chartAtomic.ts) is drawn as plain SVG on the card, themed by the same
 * palette the chart card reads from tldraw's theme. The full-run executor
 * computes the same data over the FULL table on the server (worker/worker.py's
 * chart dispatch) and the card shows that summary — the browser never receives
 * the big frame.
 */
import { Editor, T, useEditor, useValue } from 'tldraw'
import { categoryOf } from '../../../../shared/nodeGroups'
import { CHART_ATOMIC_AGGS, prepareChartAtomic } from '../../../../shared/chartAtomic'
import type { ChartAtomicAgg, ChartAtomicData, ChartAtomicKind } from '../../../../shared/chartAtomic'
import { parseTableText } from '../../../../shared/tableText'
import type { Table } from '../../../../shared/tableOps'
import { NODE_HEADER_HEIGHT_PX, NODE_ROW_HEADER_GAP_PX, NODE_WIDTH_PX, getNodeRowHeightPx } from '../../constants'
import { Port, ShapePort } from '../../ports/Port'
import {
	areAnyInputsOutOfDate,
	ExecutionResult,
	InfoValues,
	InputValues,
	NodeComponentProps,
	NodeDefinition,
	updateNode,
	wiredOrOwnText,
} from './shared'
import { getWiredSourceTitle, isInputWired, getNodeInputPortValues } from '../nodePorts'
import { NodeShape } from '../NodeShapeUtil'
import { NodeMultiSelect, NodeSelect, PortRow, stopEvent, WireField } from './fields'
import { UiEmpty, UiSelect, UiTextArea, UiTextInput } from '../../../ui'
import { getChartTheme } from './DataNodes'
import type { ChartTheme } from '../../../../shared/chartOption'

const BASE = NODE_HEADER_HEIGHT_PX + NODE_ROW_HEADER_GAP_PX
/** The card's chart area, in px (self-drawn SVG — much lighter than the echarts card). */
export const CHART_ATOMIC_VIEW_PX = 170

const AGG_OPTIONS: { value: ChartAtomicAgg; label: string }[] = [
	{ value: 'none', label: 'None (raw)' },
	{ value: 'sum', label: 'Sum' },
	{ value: 'avg', label: 'Average' },
	{ value: 'count', label: 'Count' },
	{ value: 'min', label: 'Min' },
	{ value: 'max', label: 'Max' },
]

function out(x: number = NODE_WIDTH_PX): ShapePort {
	return { id: 'output', x, y: NODE_HEADER_HEIGHT_PX / 2, terminal: 'start', dataType: 'text' }
}

// ---------------------------------------------------------------------------
// The self-drawn SVG (no chart library — the atoms stay dependency-free)
// ---------------------------------------------------------------------------

function formatTick(value: number): string {
	if (Math.abs(value) >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
	if (Math.abs(value) >= 1_000) return `${(value / 1_000).toFixed(1)}k`
	return `${Math.round(value * 100) / 100}`
}

function truncate(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/** One series' polyline, split into segments around null values (a null is a gap,
 * never a zero — the same null semantics the aggregation applies). */
function linePoints(
	labels: string[],
	values: (number | null)[],
	rect: { x: number; y: number; w: number; h: number },
	min: number,
	max: number
): string[] {
	const points: string[] = []
	let segment: string[] = []
	const span = max - min || 1
	values.forEach((value, i) => {
		if (value == null || !Number.isFinite(value)) {
			if (segment.length > 1) points.push(segment.join(' '))
			segment = []
			return
		}
		const x = rect.x + (labels.length === 1 ? rect.w / 2 : (i / (labels.length - 1)) * rect.w)
		const y = rect.y + rect.h - ((value - min) / span) * rect.h
		segment.push(`${Math.round(x * 10) / 10},${Math.round(y * 10) / 10}`)
	})
	if (segment.length > 1) points.push(segment.join(' '))
	return points
}

function ChartAtomicSvg({
	data,
	theme,
	title,
}: {
	data: ChartAtomicData
	theme: ChartTheme
	title?: string
}) {
	const palette = theme.palette ?? ['#4f8ef7', '#f7a54f', '#54b26a', '#8f6ff7', '#f76f6f']
	const width = 400
	const height = CHART_ATOMIC_VIEW_PX - 10
	const left = 44
	const top = 26
	const bottom = 34
	const rect = { x: left, y: top, w: width - left - 12, h: height - top - bottom }
	const axisColor = theme.axis ?? '#999'
	const textColor = theme.text ?? '#666'
	const splitColor = theme.split ?? '#eee'

	const allValues = data.series.flatMap((s) => s.values.filter((v): v is number => v != null))
	const max = allValues.length ? Math.max(...allValues) : 1
	const min = allValues.some((v) => v < 0) ? Math.min(...allValues) : 0
	const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => min + (max - min) * f)
	const labelEvery = Math.max(1, Math.ceil(data.labels.length / 7))
	const shownLabels = data.labels.filter((_, i) => i % labelEvery === 0)

	return (
		<svg
			className="ChartAtomicNode-svg"
			viewBox={`0 0 ${width} ${height}`}
			style={{ width: '100%', height: CHART_ATOMIC_VIEW_PX }}
			role="img"
			aria-label={title || `chart ${data.kind}`}
		>
			{title ? (
				<text x={width / 2} y={14} textAnchor="middle" fontSize={11} fill={textColor}>
					{truncate(title, 40)}
				</text>
			) : null}
			{/* y grid + ticks */}
			{ticks.map((tick, i) => {
				const y = rect.y + rect.h - (tick - min) / ((max - min) || 1) * rect.h
				return (
					<g key={i}>
						<line x1={rect.x} y1={y} x2={rect.x + rect.w} y2={y} stroke={splitColor} strokeWidth={1} />
						<text x={rect.x - 4} y={y + 3} textAnchor="end" fontSize={8} fill={textColor}>
							{formatTick(tick)}
						</text>
					</g>
				)
			})}
			{/* x axis */}
			<line x1={rect.x} y1={rect.y + rect.h} x2={rect.x + rect.w} y2={rect.y + rect.h} stroke={axisColor} strokeWidth={1} />
			{data.kind !== 'pie' &&
				shownLabels.map((label, i) => {
					const index = data.labels.indexOf(label, i * labelEvery)
					if (index < 0) return null
					const x = data.labels.length === 1 ? rect.x + rect.w / 2 : rect.x + (index / (data.labels.length - 1)) * rect.w
					return (
						<text key={`${label}-${index}`} x={x} y={rect.y + rect.h + 12} textAnchor="middle" fontSize={8} fill={textColor}>
							{truncate(label, 8)}
						</text>
					)
				})}
			{data.kind === 'line' &&
				data.series.map((series, s) =>
					linePoints(data.labels, series.values, rect, min, max).map((points, seg) => (
						<polyline
							key={`${s}-${seg}`}
							points={points}
							fill="none"
							stroke={palette[s % palette.length]}
							strokeWidth={1.5}
						/>
					))
				)}
			{data.kind === 'bar' &&
				data.series.map((series, s) =>
					series.values.map((value, i) => {
						if (value == null || !Number.isFinite(value)) return null
						const slot = rect.w / Math.max(1, data.labels.length)
						const barW = Math.max(1, (slot / data.series.length) * 0.8)
						const x = rect.x + i * slot + (slot - barW * data.series.length) / 2 + s * barW
						const h = ((value - min) / ((max - min) || 1)) * rect.h
						return (
							<rect
								key={`${s}-${i}`}
								x={Math.round(x)}
								y={Math.round(rect.y + rect.h - h)}
								width={Math.round(barW)}
								height={Math.max(0, Math.round(h))}
								fill={palette[s % palette.length]}
							/>
						)
					})
				)}
			{data.kind === 'pie' && <PieSlices data={data} rect={rect} palette={palette} />}
		</svg>
	)
}

function polar(cx: number, cy: number, r: number, angle: number): [number, number] {
	return [cx + r * Math.cos(angle - Math.PI / 2), cy + r * Math.sin(angle - Math.PI / 2)]
}

function PieSlices({
	data,
	rect,
	palette,
}: {
	data: ChartAtomicData
	rect: { x: number; y: number; w: number; h: number }
	palette: string[]
}) {
	const values = (data.series[0]?.values ?? []).map((v) => (v == null ? 0 : v))
	const total = values.reduce((a, b) => a + b, 0)
	if (total <= 0) return null
	const cx = rect.x + rect.w / 2
	const cy = rect.y + rect.h / 2
	const r = Math.min(rect.w, rect.h) / 2
	let angle = 0
	return (
		<g>
			{values.map((value, i) => {
				const sweep = (value / total) * Math.PI * 2
				const [x1, y1] = polar(cx, cy, r, angle)
				const [x2, y2] = polar(cx, cy, r, angle + sweep)
				const large = sweep > Math.PI ? 1 : 0
				const d = `M ${cx} ${cy} L ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r} ${r} 0 ${large} 1 ${x2.toFixed(2)} ${y2.toFixed(2)} Z`
				angle += sweep
				return <path key={i} d={d} fill={palette[i % palette.length]} stroke="none" />
			})}
			{/* legend: top labels beside the pie */}
			{data.labels.slice(0, PIE_LEGEND_COUNT).map((label, i) => (
				<g key={label}>
					<rect x={cx + r + 10} y={cy - 30 + i * 12} width={8} height={8} fill={palette[i % palette.length]} />
					<text x={cx + r + 22} y={cy - 22 + i * 12} fontSize={8} fill="#666">
						{truncate(label, 10)}
					</text>
				</g>
			))}
		</g>
	)
}

const PIE_LEGEND_COUNT = 6

// ---------------------------------------------------------------------------
// One shared definition body, three types
// ---------------------------------------------------------------------------

interface ChartAtomicNodeBase {
	type: ChartAtomicKindType
	text: string
	x: string
	y: string
	agg: string
	title: string
	error: string | null
	/** The last prepared chart data (JSON ChartAtomicData) — the card's rendered truth. */
	chartData?: string | null
	/** Rows the last prepare saw (preview window or full run). */
	rowCount?: number
}

type ChartAtomicKindType = 'chart_line' | 'chart_bar' | 'chart_pie'

const KIND_OF: Record<ChartAtomicKindType, ChartAtomicKind> = {
	chart_line: 'line',
	chart_bar: 'bar',
	chart_pie: 'pie',
}

/** Fields shared by the three validators (each type pins its own literal `type`). */
function chartAtomicFields<K extends ChartAtomicKindType>(type: K) {
	return {
		type: T.literal(type),
		text: T.string,
		x: T.string,
		y: T.string,
		agg: T.string,
		title: T.string,
		error: T.string.nullable(),
		chartData: T.string.nullable().optional(),
		rowCount: T.number.optional(),
	}
}

function defaultFields(type: ChartAtomicKindType): ChartAtomicNodeBase {
	return {
		type,
		text: '',
		x: '',
		y: '',
		agg: 'sum',
		title: '',
		error: null,
		chartData: null,
		rowCount: 0,
	}
}

/** The table the card currently shows: the wired value (≤ the preview window that
 * travels the wire), else the card's own text. A wired-but-empty value is an empty
 * table (never a fallback to stale text). */
function liveTable(editor: Editor, shape: NodeShape, node: ChartAtomicNodeBase): Table {
	try {
		let text = node.text
		if (isInputWired(editor, shape.id, 'data')) {
			const value = getNodeInputPortValues(editor, shape.id).data?.value
			text = typeof value === 'string' ? value : ''
		}
		return parseTableText(text)
	} catch {
		return { headers: [], rows: [] }
	}
}

abstract class ChartAtomicDefinition<Node extends ChartAtomicNodeBase> extends NodeDefinition<Node> {
	override showsOutput = true
	override defaultWidthPx = 440
	resultKeys = ['error', 'chartData', 'rowCount'] as const
	abstract readonly kind: ChartAtomicKind

	getBodyHeightPx(shape: NodeShape, node: Node) {
		const rowPx = getNodeRowHeightPx(shape.props.fontSize)
		const dataWired = isInputWired(this.editor, shape.id, 'data')
		// data port row + x/y/agg/title rows, then the chart area (+ the text
		// fallback's placeholder rows while nothing is wired).
		return rowPx * 5 + CHART_ATOMIC_VIEW_PX + 6 + (dataWired ? 0 : rowPx * 1.5)
	}

	getPorts(shape: NodeShape, node: Node): Record<string, ShapePort> {
		return {
			data: { id: 'data', x: 0, y: BASE + getNodeRowHeightPx(shape.props.fontSize) * 0.5, terminal: 'end', dataType: 'text' },
			output: out(this.getWidthPx(shape, node)),
		}
	}

	async execute(shape: NodeShape, node: Node, inputs: InputValues): Promise<ExecutionResult> {
		try {
			const dataWired = isInputWired(this.editor, shape.id, 'data')
			const text = wiredOrOwnText(inputs, 'data', dataWired, node.text, getWiredSourceTitle(this.editor, shape.id, 'data'))
			const table = parseTableText(text)
			if (table.headers.length === 0) throw new Error('No table to chart. Wire in a table.')
			const data = prepareChartAtomic(table, {
				kind: this.kind,
				x: node.x,
				y: splitY(node.y),
				agg: (node.agg as ChartAtomicAgg) ?? 'sum',
				title: node.title || undefined,
			})
			updateNode(this.editor, shape, ((n: Node) => ({ ...n, error: null, chartData: JSON.stringify(data), rowCount: data.rowCount })) as never, false)
			return { output: JSON.stringify(data) }
		} catch (error) {
			updateNode(this.editor, shape, ((n: Node) => ({ ...n, error: (error as Error).message })) as never, false)
			throw error
		}
	}

	getOutputInfo(shape: NodeShape, node: Node, inputs: InfoValues): InfoValues {
		return {
			output: {
				value: node.chartData ?? null,
				isOutOfDate: areAnyInputsOutOfDate(inputs) || shape.props.isOutOfDate,
				dataType: 'text',
			},
		}
	}
}

function splitY(value: string): string[] {
	return value
		.split(',')
		.map((part) => part.trim())
		.filter(Boolean)
}

// --- The three concrete cards ------------------------------------------------

function chartLineValidator() {
	return T.object(chartAtomicFields('chart_line'))
}
export const ChartLineNode = chartLineValidator()
export type ChartLineNode = T.TypeOf<typeof ChartLineNode>

export class ChartLineNodeDefinition extends ChartAtomicDefinition<ChartLineNode> {
	static type = 'chart_line' as const
	static validator = ChartLineNode
	title = 'Line chart'
	heading = 'Line'
	kind = 'line' as const
	icon = <span className="NodeShape-emoji">📈</span>
	category = categoryOf('chart')
	getDefault(): ChartLineNode {
		return { ...defaultFields('chart_line'), agg: 'none' } as ChartLineNode
	}
	Component = ChartAtomicComponent as unknown as React.ComponentType<NodeComponentProps<ChartLineNode>>
}

function chartBarValidator() {
	return T.object(chartAtomicFields('chart_bar'))
}
export const ChartBarNode = chartBarValidator()
export type ChartBarNode = T.TypeOf<typeof ChartBarNode>

export class ChartBarNodeDefinition extends ChartAtomicDefinition<ChartBarNode> {
	static type = 'chart_bar' as const
	static validator = ChartBarNode
	title = 'Bar chart'
	heading = 'Bar'
	kind = 'bar' as const
	icon = <span className="NodeShape-emoji">📊</span>
	category = categoryOf('chart')
	getDefault(): ChartBarNode {
		return defaultFields('chart_bar') as ChartBarNode
	}
	Component = ChartAtomicComponent as unknown as React.ComponentType<NodeComponentProps<ChartBarNode>>
}

function chartPieValidator() {
	return T.object(chartAtomicFields('chart_pie'))
}
export const ChartPieNode = chartPieValidator()
export type ChartPieNode = T.TypeOf<typeof ChartPieNode>

export class ChartPieNodeDefinition extends ChartAtomicDefinition<ChartPieNode> {
	static type = 'chart_pie' as const
	static validator = ChartPieNode
	title = 'Pie chart'
	heading = 'Pie'
	kind = 'pie' as const
	icon = <span className="NodeShape-emoji">🥧</span>
	category = categoryOf('chart')
	getDefault(): ChartPieNode {
		return defaultFields('chart_pie') as ChartPieNode
	}
	Component = ChartAtomicComponent as unknown as React.ComponentType<NodeComponentProps<ChartPieNode>>
}

// --- The shared card body ----------------------------------------------------

function ChartAtomicComponent({ shape, node }: NodeComponentProps<ChartAtomicNodeBase & { type: string }>) {
	const editor = useEditor()
	const kind = KIND_OF[node.type as ChartAtomicKindType]
	const dataWired = isInputWired(editor, shape.id, 'data')
	const sourceTitle = useValue('chart atomic source title', () => getWiredSourceTitle(editor, shape.id, 'data'), [editor, shape.id])
	const table = useValue(
		'chart atomic source',
		() => liveTable(editor, shape, node),
		[editor, shape.id, node.text, dataWired, shape.id]
	)
	const theme = useValue('chart atomic theme', () => getChartTheme(editor), [editor])
	const set = (patch: Partial<ChartAtomicNodeBase>) =>
		updateNode(editor, shape, ((n: ChartAtomicNodeBase) => ({ ...n, ...patch })) as never, false)

	// The rendered truth: the last run's / full-run's prepared data. Without one,
	// the card previews live from the (≤ preview window) wired table.
	const prepared = useValue(
		'chart atomic prepared',
		() => {
			if (node.chartData) {
				try {
					return JSON.parse(node.chartData) as ChartAtomicData
				} catch {
					// fall through to the live preview
				}
			}
			if (table.headers.length === 0) return null
			try {
				return prepareChartAtomic(table, { kind, x: node.x, y: splitY(node.y), agg: (node.agg as ChartAtomicAgg) ?? 'sum' })
			} catch {
				return null
			}
		},
		[node.chartData, table, node.x, node.y, node.agg, kind]
	)
	const fromFullRun = !!node.chartData && prepared?.rowCount !== table.rows.length

	const headers = table.headers
	const xResolved = headers.includes(node.x) || !node.x ? node.x : ''
	const ySelected = splitY(node.y).filter((col) => headers.includes(col))

	return (
		<div className="ChartAtomicNode">
			<PortRow shapeId={shape.id} portId="data" label="Table" dataType="text" />
			{!dataWired && (
				<UiTextArea
					className="NodeField-textarea"
					mono
					rows={2}
					value={node.text}
					placeholder="Paste a table (CSV) — or wire one in"
					onChange={(text) => set({ text })}
				/>
			)}
			<WireField shapeId={shape.id} fieldKey="x" label="X column">
				<NodeSelect
					className="NodeField-select"
					value={xResolved || node.x}
					title="X column"
					onPointerDown={stopEvent}
					onChange={(e) => set({ x: e.target.value })}
				>
					<option value="">(first column)</option>
					{headers.map((header) => (
						<option key={header} value={header}>
							{header}
						</option>
					))}
				</NodeSelect>
			</WireField>
			<WireField shapeId={shape.id} fieldKey="y" label="Y columns">
				<NodeMultiSelect
					emptyLabel="Choose columns"
					values={ySelected}
					options={headers.map((header) => ({ value: header, label: header }))}
					onChange={(next) => set({ y: next.join(',') })}
				/>
			</WireField>
			<WireField shapeId={shape.id} fieldKey="agg" label="Summary">
				<UiSelect
					value={(node.agg as ChartAtomicAgg) ?? 'sum'}
					options={kind === 'line' ? AGG_OPTIONS : AGG_OPTIONS.filter((o) => o.value !== 'none')}
					onChange={(agg) => set({ agg })}
				/>
			</WireField>
			<WireField shapeId={shape.id} fieldKey="title" label="Title">
				<UiTextInput value={node.title} placeholder="chart title" onChange={(title) => set({ title })} />
			</WireField>
			{prepared && (
				<div className="ChartAtomicNode-info">
					<span title={`x = ${prepared.xCol}, y = ${prepared.yCols.join(', ')}`}>
						{prepared.labels.length} × {prepared.series.length} pts
						{prepared.capped ? ` (of ${prepared.rowCount.toLocaleString()} rows)` : ''}
						{fromFullRun ? ' · full run' : ''}
					</span>
					<span className="ChartAtomicNode-palette" title="series palette">
						{(theme.palette ?? []).slice(0, Math.max(1, prepared.series.length)).map((color, i) => (
							<i key={i} style={{ background: color }} />
						))}
					</span>
				</div>
			)}
			{prepared ? (
				<ChartAtomicSvg data={prepared} theme={theme} title={node.title || undefined} />
			) : dataWired ? (
				<UiEmpty text={sourceTitle ? `No table from ${sourceTitle}` : 'Wire in a table'} />
			) : (
				<UiEmpty text="Wire in a table, or paste one" />
			)}
		</div>
	)
}
