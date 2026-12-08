/**
 * M5 (atomic-pipeline): the chart atomic family — `chart_line` / `chart_bar` /
 * `chart_pie`. The three atoms each promise ONE visual mapping (category → mark)
 * with a converged parameter set (x column, y columns, aggregate, title), so the
 * 17-parameter chart card's most-used kinds exist as honest ≤6-param atoms.
 *
 * This module is the pure half both sides share:
 *   - the browser card renders the returned data as self-drawn SVG (no echarts,
 *     no new dependency — the atomic cards are deliberately light);
 *   - the server's full-run executor (server/fullRun.ts → worker/worker.py)
 *     computes the SAME data over the FULL table with pandas, so a 1M-row run
 *     answers with a small aggregated summary and the browser never sees the
 *     big frame.
 *
 * Everything here is pure: table text in (≤ the preview window on the client,
 * full on the server), small JSON out.
 */

import { resolveColumns } from './chartOption'
import { toNumber } from './tableText'
import type { Table } from './tableOps'

/** The three atomic kinds. Each is one visual mapping, not a kind picker. */
export const CHART_ATOMIC_KINDS = ['line', 'bar', 'pie'] as const
export type ChartAtomicKind = (typeof CHART_ATOMIC_KINDS)[number]

/** Aggregations. `none` exists only for line (raw passthrough, binned when over the
 * point cap); bar/pie always aggregate, so a 1M-row table can never become 1M marks. */
export const CHART_ATOMIC_AGGS = ['none', 'sum', 'avg', 'count', 'min', 'max'] as const
export type ChartAtomicAgg = (typeof CHART_ATOMIC_AGGS)[number]

/** Hard cap on drawn points (per series). Line bins beyond it; bar keeps the top
 * categories and lumps the rest; pie keeps the top slices and lumps the rest. */
export const CHART_ATOMIC_POINT_CAP = 1000
/** Pie slices beyond this fold into "Other". */
export const PIE_MAX_SLICES = 12

export interface ChartAtomicSpec {
	kind: ChartAtomicKind
	/** Category / x column. */
	x: string
	/** Value column(s); one series each (pie uses the first). */
	y: string[]
	agg: ChartAtomicAgg
	title?: string
}

/** The small data a chart atomic renders (and a full-run summary carries). */
export interface ChartAtomicData {
	kind: ChartAtomicKind
	/** The resolved x column (fallbacks applied, same rules as the chart card). */
	xCol: string
	/** The resolved y columns, in series order. */
	yCols: string[]
	/** Category labels, in draw order. */
	labels: string[]
	/** One series per y column; `values[i]` aligns with `labels[i]` (null = no data). */
	series: { name: string; values: (number | null)[] }[]
	/** Rows the chart saw (the preview window on the client, the full table on the server). */
	rowCount: number
	/** True when the draw was capped: line binned, bar/pie folded the tail into "(other)". */
	capped: boolean
	/** Only when the draw was capped: input categories/points the cap folded. */
	droppedCount?: number
}

/** Aggregate a list of numbers; empty stays null (never a fake 0). */
function aggregate(values: number[], agg: ChartAtomicAgg): number | null {
	if (!values.length) return null
	switch (agg) {
		case 'avg':
			return values.reduce((a, b) => a + b, 0) / values.length
		case 'count':
			return values.length
		case 'min':
			return Math.min(...values)
		case 'max':
			return Math.max(...values)
		default:
			return values.reduce((a, b) => a + b, 0)
	}
}

function round3(n: number): number {
	return Math.round(n * 1000) / 1000
}

/** A cell's number: an empty (or whitespace) cell is NOT a number — a gap, never
 * a zero (the atomic charts' null semantics, test-locked in tests/chartAtomic.test.ts). */
function parseNumeric(value: string | undefined): number {
	const text = (value ?? '').trim()
	if (text === '') return NaN
	return toNumber(text)
}

/** Numeric sort for labels that are all numbers, else plain string sort. */
function labelComparator(labels: string[]): (a: string, b: string) => number {
	const nonEmpty = labels.filter((v) => v.trim() !== '')
	if (nonEmpty.length && nonEmpty.every((v) => v.trim() !== '' && Number.isFinite(Number(v.trim())))) {
		return (a, b) => Number(a) - Number(b)
	}
	return (a, b) => a.localeCompare(b)
}

/** Group rows by the x cell, in encounter order, and collect each series' numbers. */
function groupByX(
	table: Table,
	xIndex: number,
	yIndexes: number[]
): { order: string[]; buckets: Map<string, number[][]> } {
	const order: string[] = []
	const buckets = new Map<string, number[][]>()
	for (const row of table.rows) {
		const label = row[xIndex] ?? ''
		if (label.trim() === '') continue // an empty x never becomes a category
		let bucket = buckets.get(label)
		if (!bucket) {
			bucket = yIndexes.map(() => [])
			buckets.set(label, bucket)
			order.push(label)
		}
		for (let i = 0; i < yIndexes.length; i++) {
			const value = parseNumeric(row[yIndexes[i]])
			if (Number.isFinite(value)) bucket[i].push(value)
		}
	}
	return { order, buckets }
}

/** Fold the smallest-value tail of `labels` into a single "(other)" category so a
 * wide table still draws: keeps `keep` entries (by total desc), sums the rest. */
function foldTail(
	labels: string[],
	buckets: Map<string, number[][]>,
	agg: ChartAtomicAgg,
	keep: number
): { labels: string[]; buckets: Map<string, number[][]>; dropped: number } {
	const total = (label: string) => {
		const bucket = buckets.get(label)
		if (!bucket) return 0
		return bucket.reduce((sum, values) => sum + (aggregate(values, agg) ?? 0), 0)
	}
	const ranked = [...labels].sort((a, b) => total(b) - total(a))
	const kept = ranked.slice(0, keep)
	const tail = ranked.slice(keep)
	if (!tail.length) return { labels, buckets, dropped: 0 }
	const first = buckets.values().next().value
	const merged: number[][] = Array.from({ length: first ? first.length : 0 }, () => [] as number[])
	for (const label of tail) {
		const bucket = buckets.get(label)
		if (!bucket) continue
		for (let i = 0; i < bucket.length; i++) merged[i].push(...bucket[i])
	}
	const out = new Map<string, number[][]>(buckets)
	for (const label of tail) out.delete(label)
	out.set('(other)', merged)
	return { labels: [...kept.sort(labelComparator(labels)), '(other)'], buckets: out, dropped: tail.length }
}

/** Evenly bin an ordered row set into ≤ `cap` buckets (per-series mean), for an
 * unaggregated line over more points than the cap. Bin labels come from the x
 * cell of each bucket's first row. */
function binRows(
	table: Table,
	xIndex: number,
	yIndexes: number[],
	cap: number
): { labels: string[]; series: (number | null)[][]; dropped: number } {
	const rows = table.rows
	const count = rows.length
	const size = Math.max(1, Math.ceil(count / cap))
	const labels: string[] = []
	const series = yIndexes.map(() => [] as (number | null)[])
	for (let start = 0; start < count; start += size) {
		const end = Math.min(count, start + size)
		labels.push(rows[start][xIndex] ?? '')
		for (let s = 0; s < yIndexes.length; s++) {
			const values: number[] = []
			for (let r = start; r < end; r++) {
				const value = parseNumeric(rows[r][yIndexes[s]])
				if (Number.isFinite(value)) values.push(value)
			}
			series[s].push(aggregate(values, 'avg'))
		}
	}
	return { labels, series, dropped: count }
}

/**
 * The chart data for one atomic spec. Pure; throws only when there is nothing to
 * draw (no columns at all) — column fallbacks follow the chart card's own
 * `resolveColumns` rules so both pick the same series.
 */
export function prepareChartAtomic(table: Table, spec: ChartAtomicSpec): ChartAtomicData {
	const resolved = resolveColumns(table, spec.kind === 'line' ? spec.x : spec.x, spec.y)
	const xIndex = table.headers.indexOf(resolved.xCol)
	const yIndexes = resolved.yCols.map((col) => table.headers.indexOf(col))
	if (xIndex < 0 || table.headers.length === 0) throw new Error('Chart: the table has no columns to draw')

	const base = {
		kind: spec.kind,
		xCol: resolved.xCol,
		yCols: resolved.yCols,
		rowCount: table.rows.length,
	}

	// Line with no aggregation: one point per row (binned when over the cap).
	if (spec.kind === 'line' && spec.agg === 'none') {
		if (table.rows.length <= CHART_ATOMIC_POINT_CAP) {
			const series = yIndexes.map((index, s) => ({
				name: resolved.yCols[s],
				values: table.rows.map((row) => {
					const value = parseNumeric(row[index])
					return Number.isFinite(value) ? round3(value) : null
				}),
			}))
			return { ...base, labels: table.rows.map((row) => row[xIndex] ?? ''), series, capped: false }
		}
		const binned = binRows(table, xIndex, yIndexes, CHART_ATOMIC_POINT_CAP)
		return {
			...base,
			labels: binned.labels,
			series: yIndexes.map((_, s) => ({ name: resolved.yCols[s], values: binned.series[s] })),
			capped: true,
			droppedCount: binned.dropped,
		}
	}

	// Everything else: group by the x cell, aggregate, then cap.
	const agg: ChartAtomicAgg = spec.agg === 'none' ? 'sum' : spec.agg
	const { order, buckets } = groupByX(table, xIndex, yIndexes)
	if (!order.length) {
		return { ...base, labels: [], series: resolved.yCols.map((name) => ({ name, values: [] })), capped: false }
	}

	let capped = false
	let droppedCount: number | undefined
	let labels = order
	let effective = buckets
	if (spec.kind === 'pie' && order.length > PIE_MAX_SLICES) {
		const folded = foldTail(order, buckets, agg, PIE_MAX_SLICES - 1)
		labels = folded.labels
		effective = folded.buckets
		capped = true
		droppedCount = folded.dropped
	} else if (spec.kind === 'bar' && order.length > CHART_ATOMIC_POINT_CAP) {
		const folded = foldTail(order, buckets, agg, CHART_ATOMIC_POINT_CAP)
		labels = folded.labels
		effective = folded.buckets
		capped = true
		droppedCount = folded.dropped
	} else {
		labels = [...labels].sort(labelComparator(labels))
	}

	return {
		...base,
		labels,
		series: resolved.yCols.map((name, s) => ({
			name,
			values: labels.map((label) => {
				const values = effective.get(label)?.[s]
				const result = values ? aggregate(values, agg) : null
				return result == null ? null : round3(result)
			}),
		})),
		capped,
		...(droppedCount !== undefined ? { droppedCount } : {}),
	}
}
