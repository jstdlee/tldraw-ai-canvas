import classNames from 'classnames'
import {
	CubicBezier2d,
	Editor,
	Group2d,
	IndexKey,
	Mat,
	RecordProps,
	SVGContainer,
	ShapeUtil,
	TLHandle,
	TLHandleDragInfo,
	TLShape,
	TLShapeId,
	Vec,
	VecLike,
	VecModel,
	clamp,
	createShapeId,
	useEditor,
	useValue,
	vecModelValidator,
} from 'tldraw'
import { isWireLocked } from '../nodeGuards'
import { dropWireOnShape } from '../execution/arrows'
import { onCanvasNodePickerState } from '../components/OnCanvasNodePicker'
import { NEW_NODE_FONT_PX, PORT_TYPE_COLORS, PortDataType } from '../constants'
import {
	getAllConnectedNodes,
	getNodeOutputPortInfo,
	getNodePorts,
	getPortDataType,
} from '../nodes/nodePorts'
import { STOP_EXECUTION } from '../nodes/types/shared'
import { getPortAtPoint } from '../ports/getPortAtPoint'
import { findFirstCompatiblePort } from '../ports/portCompatibility'
import { updatePortState } from '../ports/portState'
import { wireSchemaViolation } from '../schemaGuard'
import { queueFlowToast } from '../flowSafety'
import {
	createOrUpdateConnectionBinding,
	getConnectionBindingPositionInPageSpace,
	getConnectionBindings,
	removeConnectionBinding,
} from './ConnectionBindingUtil'
import { getZippedConnectionPath } from './zipWires'

const CONNECTION_TYPE = 'connection'

declare module 'tldraw' {
	export interface TLGlobalShapePropsMap {
		[CONNECTION_TYPE]: {
			start: VecModel
			end: VecModel
		}
	}
}

export type ConnectionShape = TLShape<typeof CONNECTION_TYPE>

export class ConnectionShapeUtil extends ShapeUtil<ConnectionShape> {
	static override type = CONNECTION_TYPE
	static override props: RecordProps<ConnectionShape> = {
		start: vecModelValidator,
		end: vecModelValidator,
	}

	/** Connection ID that will be replaced if the current drag completes on an occupied port. */
	private pendingReplacementId: TLShapeId | null = null

	/**
	 * M2 wire schema guard: the rejection seen on the last drag tick (the port it hovered and
	 * the reason), kept so the drag's end can tell "the user tried to drop on a port whose
	 * declared input schema refuses this wire" (worth a toast) apart from an ordinary miss.
	 */
	private pendingSchemaReject: { port: { shapeId: TLShapeId; portId: string }; reason: string } | null = null

	getDefaultProps(): ConnectionShape['props'] {
		return {
			start: { x: 0, y: 0 },
			end: { x: 100, y: 100 },
		}
	}

	override canEdit(_shape: ConnectionShape) {
		return false
	}
	override canResize(_shape: ConnectionShape) {
		return false
	}
	override hideResizeHandles(_shape: ConnectionShape) {
		return true
	}
	override hideRotateHandle(_shape: ConnectionShape) {
		return true
	}
	override hideSelectionBoundsBg(_shape: ConnectionShape) {
		return true
	}
	override hideSelectionBoundsFg(_shape: ConnectionShape) {
		return true
	}
	override canSnap(_shape: ConnectionShape) {
		return false
	}
	override getBoundsSnapGeometry(_shape: ConnectionShape) {
		return {
			points: [],
		}
	}

	getGeometry(connection: ConnectionShape) {
		// WP43: a zipped wire is two cubics, start → lane point → end.
		const zipped = getZippedConnectionPath(this.editor, connection)
		if (zipped) {
			return new Group2d({
				children: zipped.segments.map(
					(s) =>
						new CubicBezier2d({
							start: Vec.From(s.start),
							cp1: Vec.From(s.cp1),
							cp2: Vec.From(s.cp2),
							end: Vec.From(s.end),
						})
				),
			})
		}
		const { start, end } = getConnectionTerminals(this.editor, connection)
		const [cp1, cp2] = getConnectionControlPoints(start, end)
		return new CubicBezier2d({
			start: Vec.From(start),
			cp1: Vec.From(cp1),
			cp2: Vec.From(cp2),
			end: Vec.From(end),
		})
	}

	getHandles(connection: ConnectionShape): TLHandle[] {
		const { start, end } = getConnectionTerminals(this.editor, connection)
		return [
			{
				id: 'start',
				type: 'vertex',
				index: 'a0' as IndexKey,
				x: start.x,
				y: start.y,
			},
			{
				id: 'end',
				type: 'vertex',
				index: 'a1' as IndexKey,
				x: end.x,
				y: end.y,
			},
		]
	}

	onHandleDrag(connection: ConnectionShape, { handle }: TLHandleDragInfo<ConnectionShape>) {
		// A pinned node keeps its wires: the handle does not move while either end is pinned.
		if (isWireLocked(this.editor, connection)) return connection
		const existingBindings = getConnectionBindings(this.editor, connection)
		const draggingTerminal = handle.id as 'start' | 'end'
		const oppositeTerminal = draggingTerminal === 'start' ? 'end' : 'start'
		const oppositeTerminalShapeId = existingBindings[oppositeTerminal]?.toId

		const shapeTransform = this.editor.getShapePageTransform(connection)
		const handlePagePosition = shapeTransform.applyToPoint(handle)

		const target = getPortAtPoint(this.editor, handlePagePosition, {
			margin: 8,
			terminal: handle.id as 'start' | 'end',
		})

		const existingConnectionOnTarget =
			target?.existingConnections.find((c) => c.connectionId !== connection.id) ?? null

		const nodesWhichWouldCreateACycle = oppositeTerminalShapeId
			? getAllConnectedNodes(this.editor, oppositeTerminalShapeId, draggingTerminal)
			: null

		// Determine the data type of the opposite end for type-checking
		const oppositeBinding = existingBindings[oppositeTerminal]
		let dragDataType: PortDataType | null = null
		if (oppositeBinding) {
			dragDataType = getPortDataType(
				this.editor,
				oppositeBinding.toId,
				oppositeBinding.props.portId
			)
		}

		updatePortState(this.editor, {
			eligiblePorts: {
				terminal: draggingTerminal,
				excludeNodes: nodesWhichWouldCreateACycle,
				dataType: dragDataType,
			},
		})

		// Check type compatibility
		const isTypeIncompatible =
			target &&
			dragDataType &&
			dragDataType !== 'any' &&
			target.port.dataType !== 'any' &&
			target.port.dataType !== dragDataType

		// M2 wire schema guard: when the far end is a Code card's declared input schema, the
		// source's last-run frame schema must satisfy it. A mismatch refuses the connection the
		// same way an incompatible type does, and says why on the port while the drag lasts.
		const schemaReject = !isTypeIncompatible ? this.schemaRejectFor(draggingTerminal, oppositeBinding, target) : null

		// A wire into a loop-back port (For each "Result") closes the loop on purpose.
		const oppositeIsFeedback =
			!!oppositeBinding &&
			!!getNodePorts(this.editor, oppositeBinding.toId)[oppositeBinding.props.portId]?.feedback
		const intoFeedback = draggingTerminal === 'end' ? !!target?.port.feedback : oppositeIsFeedback
		const wouldCreateACycle =
			(!intoFeedback && target && nodesWhichWouldCreateACycle?.has(target.shape.id)) ?? false
		if (!target || wouldCreateACycle || isTypeIncompatible || schemaReject) {
			this.pendingReplacementId = null
			this.pendingSchemaReject = schemaReject
			updatePortState(this.editor, {
				hintingPort: null,
				blocked: schemaReject,
			})

			removeConnectionBinding(this.editor, connection, draggingTerminal)

			return {
				...connection,
				props: {
					[handle.id]: { x: handle.x, y: handle.y },
				},
			}
		}

		// Track the connection that would be replaced, but don't delete it yet.
		// Multi-ports accept multiple connections, so skip replacement for them.
		this.pendingReplacementId =
			existingConnectionOnTarget &&
			draggingTerminal === 'end' &&
			!target.port.multi &&
			!isWireLocked(this.editor, this.editor.getShape(existingConnectionOnTarget.connectionId)!)
				? existingConnectionOnTarget.connectionId
				: null

		this.pendingSchemaReject = null
		updatePortState(this.editor, {
			hintingPort: { portId: target.port.id, shapeId: target.shape.id },
			blocked: null,
		})

		createOrUpdateConnectionBinding(this.editor, connection, target.shape, {
			portId: target.port.id,
			terminal: draggingTerminal,
		})

		return connection
	}

	/**
	 * M2 wire schema guard: the declared-input-schema rejection (if any) for the pair the
	 * drag is about to form, attached to the port under the pointer so its label can show
	 * the reason. Dragging the input end: the target is the input port to guard, the
	 * opposite binding is the source. Dragging the output end: the target is the new
	 * source, and the guard lives on the wire's already-bound input end. Never throws —
	 * a guard bug must not break a drag.
	 */
	private schemaRejectFor(
		draggingTerminal: 'start' | 'end',
		oppositeBinding: { toId: TLShapeId; props: { portId: string } } | undefined,
		target: { shape: { id: TLShapeId }; port: { id: string } } | null
	): { port: { shapeId: TLShapeId; portId: string }; reason: string } | null {
		if (!target || !oppositeBinding) return null
		try {
			const reason =
				draggingTerminal === 'end'
					? wireSchemaViolation(
							this.editor,
							oppositeBinding.toId,
							oppositeBinding.props.portId,
							target.shape.id,
							target.port.id
						)
					: wireSchemaViolation(
							this.editor,
							target.shape.id,
							target.port.id,
							oppositeBinding.toId,
							oppositeBinding.props.portId
						)
			if (reason) return { port: { shapeId: target.shape.id, portId: target.port.id }, reason }
		} catch {
			// ignored — see the doc comment
		}
		return null
	}

	onHandleDragEnd(
		connection: ConnectionShape,
		{ handle, isCreatingShape }: TLHandleDragInfo<ConnectionShape>
	) {
		// Delete the connection being replaced now that the drag is committed.
		if (this.pendingReplacementId) {
			this.editor.deleteShapes([this.pendingReplacementId])
			this.pendingReplacementId = null
		}

		updatePortState(this.editor, { hintingPort: null, eligiblePorts: null, blocked: null })

		const draggingTerminal = handle.id as 'start' | 'end'

		const bindings = getConnectionBindings(this.editor, connection)
		if (bindings[draggingTerminal]) {
			this.pendingSchemaReject = null
			return
		}

		// M2: the drag ended with no binding and a schema rejection was the last thing the
		// wire hovered — tell the user why the connection was refused (the port label is gone
		// now that the drag is over).
		if (this.pendingSchemaReject) {
			queueFlowToast(this.editor, {
				title: 'Connection refused',
				description: this.pendingSchemaReject.reason,
				severity: 'warning',
			})
			this.pendingSchemaReject = null
		}

		// Released over a rectangle, circle, note, …: the output goes into that shape.
		const releasePoint = this.editor.getShapePageTransform(connection).applyToPoint(handle)
		if (dropWireOnShape(this.editor, connection.id, draggingTerminal, releasePoint)) return

		if (isCreatingShape && draggingTerminal === 'end') {
			this.editor.selectNone()
			onCanvasNodePickerState.set(this.editor, {
				connectionShapeId: connection.id,
				location: draggingTerminal,
				onClose: () => {
					const bindings = getConnectionBindings(this.editor, connection)
					if (!bindings.start || !bindings.end) {
						this.editor.deleteShapes([connection.id])
					}
				},
				onPick: (nodeType, terminalInPageSpace) => {
					const newNodeId = createShapeId()
					this.editor.createShape({
						type: 'node',
						id: newNodeId,
						x: terminalInPageSpace.x,
						y: terminalInPageSpace.y,
						props: {
							node: nodeType,
							fontSize: NEW_NODE_FONT_PX,
						},
					})
					this.editor.select(newNodeId)

					const bindings = getConnectionBindings(this.editor, connection)
					const sourceType = bindings.start
						? (getPortDataType(this.editor, bindings.start.toId, bindings.start.props.portId) ??
							'any')
						: 'any'

					const ports = getNodePorts(this.editor, newNodeId)
					const firstCompatibleInputPort = findFirstCompatiblePort(
						Object.values(ports),
						'end',
						sourceType
					)
					if (firstCompatibleInputPort) {
						this.editor.updateShape({
							id: newNodeId,
							type: 'node',
							x: terminalInPageSpace.x - firstCompatibleInputPort.x,
							y: terminalInPageSpace.y - firstCompatibleInputPort.y,
						})

						createOrUpdateConnectionBinding(this.editor, connection, newNodeId, {
							portId: firstCompatibleInputPort.id,
							terminal: draggingTerminal,
						})
					}
				},
			})
		} else {
			if (!bindings.start || !bindings.end) {
				this.editor.deleteShapes([connection.id])
			}
		}
	}

	onHandleDragCancel() {
		this.pendingReplacementId = null
		updatePortState(this.editor, { hintingPort: null, eligiblePorts: null })
	}

	component(connection: ConnectionShape) {
		return <ConnectionShapeComponent connection={connection} />
	}

	getIndicatorPath(connection: ConnectionShape) {
		const zipped = getZippedConnectionPath(this.editor, connection)
		if (zipped) return new Path2D(zipped.d)
		const { start, end } = getConnectionTerminals(this.editor, connection)
		return new Path2D(getConnectionPath(start, end))
	}
}

function ConnectionShapeComponent({ connection }: { connection: ConnectionShape }) {
	const editor = useEditor()

	const d = useValue(
		'connection path',
		() => {
			const zipped = getZippedConnectionPath(editor, connection)
			if (zipped) return zipped.d
			const { start, end } = getConnectionTerminals(editor, connection)
			return getConnectionPath(start, end)
		},
		[editor, connection]
	)

	// Get the data type color for this connection from its start binding
	const connectionColor = useValue(
		'connectionColor',
		() => {
			const bindings = getConnectionBindings(editor, connection.id)
			if (!bindings.start) return null
			const dataType = getPortDataType(editor, bindings.start.toId, bindings.start.props.portId)
			return dataType ? PORT_TYPE_COLORS[dataType] : null
		},
		[connection.id, editor]
	)

	const isInactive = useValue(
		'isInactive',
		() => {
			const bindings = getConnectionBindings(editor, connection.id)
			if (!bindings.start) return false
			const originShapeId = bindings.start?.toId
			if (!originShapeId) return false
			const outputs = getNodeOutputPortInfo(editor, originShapeId)
			const output = outputs[bindings.start.props.portId]
			return output?.value === STOP_EXECUTION
		},
		[connection.id, editor]
	)

	return (
		<SVGContainer
			className={classNames('ConnectionShape', isInactive && 'ConnectionShape_inactive')}
		>
			<path
				d={d}
				style={connectionColor ? { stroke: connectionColor } : undefined}
			/>
		</SVGContainer>
	)
}

export function getConnectionControlPoints(start: VecLike, end: VecLike): [Vec, Vec] {
	const distance = end.x - start.x
	const adjustedDistance = Math.max(
		30,
		distance > 0 ? distance / 3 : clamp(Math.abs(distance) + 30, 0, 100)
	)
	return [new Vec(start.x + adjustedDistance, start.y), new Vec(end.x - adjustedDistance, end.y)]
}

/**
 * Page-space midpoint of a connection's bezier curve, for positioning the
 * center insert handle. Returns null when the connection isn't fully bound.
 */
export function getConnectionPageCenter(editor: Editor, connection: ConnectionShape): Vec | null {
	const bindings = getConnectionBindings(editor, connection)
	if (!bindings.start || !bindings.end) return null
	const startPage = getConnectionBindingPositionInPageSpace(editor, bindings.start)
	const endPage = getConnectionBindingPositionInPageSpace(editor, bindings.end)
	if (!startPage || !endPage) return null
	const zipped = getZippedConnectionPath(editor, connection)
	if (zipped) return zipped.middlePage
	const [cp1, cp2] = getConnectionControlPoints(startPage, endPage)
	// Cubic bezier midpoint at t=0.5: (P0 + 3·P1 + 3·P2 + P3) / 8
	return new Vec(
		(startPage.x + 3 * cp1.x + 3 * cp2.x + endPage.x) / 8,
		(startPage.y + 3 * cp1.y + 3 * cp2.y + endPage.y) / 8
	)
}

function getConnectionPath(start: VecLike, end: VecLike) {
	const [cp1, cp2] = getConnectionControlPoints(start, end)
	return `M ${start.x} ${start.y} C ${cp1.x} ${cp1.y} ${cp2.x} ${cp2.y} ${end.x} ${end.y}`
}

export function getConnectionTerminals(editor: Editor, connection: ConnectionShape) {
	let start, end

	const bindings = getConnectionBindings(editor, connection)
	const shapeTransform = Mat.Inverse(editor.getShapePageTransform(connection))
	if (bindings.start) {
		const inPageSpace = getConnectionBindingPositionInPageSpace(editor, bindings.start)
		if (inPageSpace) {
			start = Mat.applyToPoint(shapeTransform, inPageSpace)
		}
	}
	if (bindings.end) {
		const inPageSpace = getConnectionBindingPositionInPageSpace(editor, bindings.end)
		if (inPageSpace) {
			end = Mat.applyToPoint(shapeTransform, inPageSpace)
		}
	}

	if (!start) start = connection.props.start
	if (!end) end = connection.props.end

	return { start, end }
}
