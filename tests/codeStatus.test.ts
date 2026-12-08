import { describe, expect, it } from 'vitest'
import {
	CODE_SCHEMA_VERSION_START,
	displayStatus,
	isStaleUpstream,
	nextSchemaVersion,
	statusAfterEdit,
	statusAfterFixtureFailure,
	statusAfterPass,
} from '../shared/codeStatus'

describe('the three-state lifecycle (ghost → verified → stale → rerun)', () => {
	it('starts and edits as ghost; every edit bumps the schema version', () => {
		// A fresh card is a draft.
		expect(statusAfterEdit(undefined)).toBe('ghost')
		// An edit always returns to ghost, even from verified (a new contract, unverified).
		expect(statusAfterEdit('verified')).toBe('ghost')
		expect(statusAfterEdit('stale')).toBe('ghost')
		// The version bumps on every edit and never clamps back to the start.
		expect(nextSchemaVersion(undefined)).toBe(CODE_SCHEMA_VERSION_START + 1)
		expect(nextSchemaVersion(1)).toBe(2)
		expect(nextSchemaVersion(3)).toBe(4)
	})

	it('a passing fixture run verifies; a failing one drops back to ghost', () => {
		expect(statusAfterPass('ghost')).toBe('verified')
		expect(statusAfterPass('verified')).toBe('verified')
		expect(statusAfterFixtureFailure('ghost')).toBe('ghost')
		expect(statusAfterFixtureFailure('verified')).toBe('ghost')
	})

	it('verified turns stale exactly when the upstream key changed', () => {
		// Same key: still verified.
		expect(isStaleUpstream('in1=a:number', 'in1=a:number', false)).toBe(false)
		// The upstream schema changed: stale.
		expect(isStaleUpstream('in1=a:number,b:text', 'in1=a:number', false)).toBe(true)
		// Nothing recorded yet, or no tables upstream at all: not stale (nothing to compare).
		expect(isStaleUpstream(null, 'in1=a:number', false)).toBe(false)
		expect(isStaleUpstream('in1=a:number', null, false)).toBe(false)
		// The user pressed "carry on": staleness is acknowledged, never re-nagged.
		expect(isStaleUpstream('in1=a:number,b:text', 'in1=a:number', true)).toBe(false)
	})

	it('the badge shows all three states plus the carried-on acknowledgement', () => {
		expect(displayStatus('ghost', { currentUpstreamKey: 'k2', verifiedUpstreamKey: 'k1' })).toBe('ghost')
		expect(displayStatus('verified', { currentUpstreamKey: 'k1', verifiedUpstreamKey: 'k1' })).toBe('verified')
		expect(displayStatus('verified', { currentUpstreamKey: 'k2', verifiedUpstreamKey: 'k1' })).toBe('stale')
		// Carry-on: still visibly not verified, but acknowledged — it never quietly turns green.
		expect(displayStatus('verified', { currentUpstreamKey: 'k2', verifiedUpstreamKey: 'k1', carryOn: true })).toBe('carried')
		// No upstream key recorded: verified stays verified.
		expect(displayStatus('verified', {})).toBe('verified')
		// Legacy cards (no status field at all) display as ghost.
		expect(displayStatus(undefined, {})).toBe('ghost')
	})

	it('the full loop: ghost → verified → stale → rerun → verified', () => {
		let status: string | undefined = undefined // fresh card
		let version: number | undefined = undefined
		let upstreamKey: string | null = 'in1=a:number'
		const carryOn = false

		// 1. The user edits the code.
		status = statusAfterEdit(status)
		version = nextSchemaVersion(version)
		expect(status).toBe('ghost')
		expect(version).toBe(2)

		// 2. The fixture run passes → verified, recording the upstream key.
		status = statusAfterPass(status)
		expect(displayStatus(status, { currentUpstreamKey: upstreamKey, verifiedUpstreamKey: upstreamKey })).toBe('verified')

		// 3. The upstream schema changes → stale (yellow), the run cache refuses to serve it.
		upstreamKey = 'in1=a:number,b:number'
		const display = displayStatus(status, { currentUpstreamKey: upstreamKey, verifiedUpstreamKey: 'in1=a:number' })
		expect(display).toBe('stale')
		expect(isStaleUpstream(upstreamKey, 'in1=a:number', carryOn)).toBe(true)

		// 4. A rerun re-verifies against the new upstream.
		status = statusAfterPass(status)
		expect(displayStatus(status, { currentUpstreamKey: upstreamKey, verifiedUpstreamKey: upstreamKey })).toBe('verified')
	})
})
