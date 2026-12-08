import { describe, expect, it } from 'vitest'
import {
	CHART_ATOMIC_POINT_CAP,
	PIE_MAX_SLICES,
	prepareChartAtomic,
} from '../shared/chartAtomic'
import { parseTableText } from '../shared/tableText'
import type { Table } from '../shared/tableOps'

function table(text: string): Table {
	return parseTableText(text)
}

describe('prepareChartAtomic — aggregation', () => {
	it('aggregates bars per x category (sum by default)', () => {
		const data = prepareChartAtomic(table('city,sales\nOslo,3\nParis,5\nOslo,4\nParis,2'), {
			kind: 'bar',
			x: 'city',
			y: ['sales'],
			agg: 'sum',
		})
		expect(data.labels).toEqual(['Oslo', 'Paris'])
		expect(data.series[0].values).toEqual([7, 7])
		expect(data.capped).toBe(false)
		expect(data.rowCount).toBe(4)
	})

	it('applies avg/count/min/max', () => {
		const t = table('g,v\na,1\na,3\nb,10')
		const avg = prepareChartAtomic(t, { kind: 'bar', x: 'g', y: ['v'], agg: 'avg' })
		expect(avg.series[0].values).toEqual([2, 10])
		const count = prepareChartAtomic(t, { kind: 'bar', x: 'g', y: ['v'], agg: 'count' })
		expect(count.series[0].values).toEqual([2, 1])
		const min = prepareChartAtomic(t, { kind: 'bar', x: 'g', y: ['v'], agg: 'min' })
		expect(min.series[0].values).toEqual([1, 10])
	})

	it('groups lines by x when an aggregate is chosen, in natural order', () => {
		const data = prepareChartAtomic(table('d,v\nmar,1\njan,5\nfeb,2'), { kind: 'line', x: 'd', y: ['v'], agg: 'sum' })
		expect(data.labels).toEqual(['feb', 'jan', 'mar'])
		expect(data.series[0].values).toEqual([2, 5, 1])
	})

	it('keeps a raw line in row order (agg none, under the cap)', () => {
		const data = prepareChartAtomic(table('d,v\n3,1\n1,2\n2,3'), { kind: 'line', x: 'd', y: ['v'], agg: 'none' })
		expect(data.labels).toEqual(['3', '1', '2'])
		expect(data.series[0].values).toEqual([1, 2, 3])
	})

	it('pie aggregates slices and folds the tail into "(other)"', () => {
		const rows = ['c,v']
		for (let i = 0; i < PIE_MAX_SLICES + 3; i++) rows.push(`c${i},${i + 1}`)
		const data = prepareChartAtomic(table(rows.join('\n')), { kind: 'pie', x: 'c', y: ['v'], agg: 'sum' })
		expect(data.labels).toHaveLength(PIE_MAX_SLICES)
		expect(data.labels[data.labels.length - 1]).toBe('(other)')
		expect(data.capped).toBe(true)
		// 15 slices → 12 drawn: the tail holds the four smallest (1+2+3+4), folded
		// into the trailing "(other)"; kept labels keep their (string) natural order.
		expect(data.series[0].values[data.series[0].values.length - 1]).toBe(10)
		expect(data.labels[0]).toBe('c10')
		expect(data.series[0].values[0]).toBe(11)
	})
})

describe('prepareChartAtomic — binning', () => {
	it('bins an unaggregated line over the point cap into cap buckets (per-series mean)', () => {
		const rows = ['x,v']
		for (let i = 0; i < CHART_ATOMIC_POINT_CAP * 2; i++) rows.push(`${i},${i}`)
		const data = prepareChartAtomic(table(rows.join('\n')), { kind: 'line', x: 'x', y: ['v'], agg: 'none' })
		expect(data.labels.length).toBe(CHART_ATOMIC_POINT_CAP)
		expect(data.capped).toBe(true)
		expect(data.droppedCount).toBe(CHART_ATOMIC_POINT_CAP * 2)
		// Each bucket holds exactly two rows, so every binned value is a +0.5 mean.
		expect(data.series[0].values[0]).toBe(0.5)
		expect(data.series[0].values[1]).toBe(2.5)
	})

	it('leaves an unaggregated line at or under the cap unbinned', () => {
		const rows = ['x,v']
		for (let i = 0; i < CHART_ATOMIC_POINT_CAP; i++) rows.push(`${i},${i}`)
		const data = prepareChartAtomic(table(rows.join('\n')), { kind: 'line', x: 'x', y: ['v'], agg: 'none' })
		expect(data.labels.length).toBe(CHART_ATOMIC_POINT_CAP)
		expect(data.capped).toBe(false)
	})
})

describe('prepareChartAtomic — nulls and missing values', () => {
	it('drops non-numeric cells from the aggregate (never a fake 0)', () => {
		const data = prepareChartAtomic(table('g,v\na,\na,2\na,xyz\nb,4'), { kind: 'bar', x: 'g', y: ['v'], agg: 'sum' })
		expect(data.series[0].values).toEqual([2, 4])
	})

	it('aggregating a category with no numeric cells yields null, not 0', () => {
		const data = prepareChartAtomic(table('g,v\na,\na,\nb,1'), { kind: 'bar', x: 'g', y: ['v'], agg: 'sum' })
		expect(data.series[0].values[0]).toBeNull()
		expect(data.series[0].values[1]).toBe(1)
	})

	it('skips rows with an empty x cell entirely', () => {
		const data = prepareChartAtomic(table('g,v\n,9\na,1'), { kind: 'bar', x: 'g', y: ['v'], agg: 'sum' })
		expect(data.labels).toEqual(['a'])
	})

	it('raw line marks gaps as null (no invented zero)', () => {
		const data = prepareChartAtomic(table('x,v\n1,1\n2,\n3,3'), { kind: 'line', x: 'x', y: ['v'], agg: 'none' })
		expect(data.series[0].values).toEqual([1, null, 3])
	})
})

describe('prepareChartAtomic — column resolution (the chart card rules)', () => {
	it('falls back to the first numeric y column when none is named', () => {
		const data = prepareChartAtomic(table('name,qty,price\nA,1,2'), { kind: 'bar', x: 'name', y: [], agg: 'sum' })
		expect(data.yCols).toEqual(['qty'])
	})

	it('never lets x also be a series', () => {
		const data = prepareChartAtomic(table('name,qty\nA,1'), { kind: 'bar', x: 'name', y: ['name', 'qty'], agg: 'sum' })
		expect(data.yCols).toEqual(['qty'])
		expect(data.series).toHaveLength(1)
	})

	it('reports the resolved columns for the card display', () => {
		const data = prepareChartAtomic(table('d,v\n1,1'), { kind: 'line', x: '', y: ['v'], agg: 'none' })
		expect(data.xCol).toBe('d')
		expect(data.yCols).toEqual(['v'])
	})
})
