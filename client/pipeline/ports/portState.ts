import { Editor, TLShapeId } from 'tldraw'
import { PortDataType } from '../constants'
import { EditorAtom } from '../utils'
import { PortIdentifier } from './Port'

/**
 * The UI state for ports. These mostly highlight ports relevant to the user's current action.
 */
export interface PortState {
	hintingPort: PortIdentifier | null
	eligiblePorts: {
		terminal: 'start' | 'end'
		excludeNodes: Set<TLShapeId> | null
		/** Only ports matching this data type are eligible. */
		dataType: PortDataType | null
	} | null
	/**
	 * M2 wire schema guard: the port the dragged wire is currently hovering over, together
	 * with the reason its declared input schema rejects the wire — shown as a label on the
	 * port itself while the drag lasts. Null while no schema rejection is in play.
	 */
	blocked: { port: PortIdentifier; reason: string } | null
}

export const portState = new EditorAtom<PortState>('port state', () => ({
	hintingPort: null,
	eligiblePorts: null,
	blocked: null,
}))

export function updatePortState(editor: Editor, update: Partial<PortState>) {
	portState.update(editor, (state) => {
		const newState = { ...state, ...update }
		return newState
	})
}
