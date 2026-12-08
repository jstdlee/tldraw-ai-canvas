/**
 * One rich, static description per node type: the single source for AI prompts
 * (per-node specialist and "Build with AI") and for plan validation (shared/aiPlan.ts).
 * Pure data + pure functions only — no tldraw import, so this is testable in Node.
 */

import { NODE_PORTS } from './nodeCatalog'
import { NODE_DESCRIPTIONS } from './nodeDescriptions'
import { TABLE_OPS, opSpec } from './tableOps'
import { TEXT_TOOL_OPS } from './textTools'
import { TEXT_AI_OPERATIONS } from './textAiOps'
import { CHART_KINDS } from './chartOption'
import { CHART_ATOMIC_AGGS } from './chartAtomic'
import { JEV_KINDS } from './jevKinds'
import { FILTER_PRESETS } from './imageFilters'

export type FieldKind = 'text' | 'longtext' | 'code' | 'sql' | 'number' | 'boolean' | 'enum' | 'model' | 'json' | 'url'

export interface FieldSpec {
	key: string
	kind: FieldKind
	label: string
	description: string
	options?: string[]
	default?: unknown
	/** WP17: every field can be wired (an input port overrides it) unless this is false.
	 * Secrets (keyRef, apiKey, passwords) are never wirable. */
	wire?: boolean
}

export interface PortSpec {
	id: string
	dataType: string
	description: string
	/** WP26: the port's data type stays 'text' for wiring compatibility, but this value is
	 * always table text — RFC 4180 CSV out (`shared/tableText.ts`'s `toCsv`), any of CSV/TSV/
	 * semicolon/JSON/Markdown in (`parseTableText`). Lets the AI know to treat it as a table,
	 * not arbitrary text. */
	tableHint?: boolean
}

export interface NodeSpec {
	type: string
	title: string
	group: string
	purpose: string
	useWhen: string
	inputs: PortSpec[]
	outputs: PortSpec[]
	fields: FieldSpec[]
	assistant: {
		role: string
		chips: string[]
		rules?: string[]
	}
	/** Hidden from the toolbar / on-canvas picker: the AI may not add one. */
	hidden?: boolean
}

function port(id: string, dataType: string, description: string): PortSpec {
	return { id, dataType, description }
}

/** A 'text' port that specifically carries table text (WP26: see `PortSpec.tableHint`). */
function tablePort(id: string, description: string): PortSpec {
	return { id, dataType: 'text', description, tableHint: true }
}

function field(
	key: string,
	kind: FieldKind,
	label: string,
	description: string,
	options?: string[],
	def?: unknown,
	wire: boolean = true
): FieldSpec {
	return { key, kind, label, description, options, default: def, wire }
}

const TEXT_AI_OP_IDS = TEXT_AI_OPERATIONS.map((o) => o.id)
const CHART_KIND_IDS = CHART_KINDS.map((k) => k.id)
const JEV_KIND_IDS = JEV_KINDS.map((k) => k.id)

const TABLE_OP_IDS = TABLE_OPS.filter((spec) => !spec.hidden).map((spec) => spec.id)
const FILTER_PRESET_NAMES = Object.keys(FILTER_PRESETS)
const TEXT_TOOL_OP_IDS = TEXT_TOOL_OPS.map((o) => o.id)

const NET_TOOL_IDS = [
	'ping', 'traceroute', 'dig', 'dns', 'reverse_dns', 'port', 'whois',
	'http_headers', 'my_ips', 'subnet', 'subnet_split', 'ip_info',
]

const IMAGE_TOOL_IDS = ['info', 'convert', 'pixelate', 'border', 'round', 'watermark', 'square', 'data_url', 'look']

function title(type: string): string {
	return NODE_DESCRIPTIONS[type]?.title ?? type
}

function purpose(type: string): string {
	return NODE_DESCRIPTIONS[type]?.description ?? ''
}

/** shared/nodeGroups.ts duplicated here (no tldraw import boundary issue, but this
 * file must stay pure too, and importing it is fine — it's shared/ already). */
import { NODE_CATEGORY } from './nodeGroups'

function groupOf(type: string): string {
	return NODE_CATEGORY[type] ?? 'flow'
}

const llmFields = (modelLabel = 'Model'): FieldSpec[] => [
	field('model', 'model', modelLabel, 'The model to call. Empty uses the default model for this job.'),
	field('system', 'longtext', 'System prompt', 'Extra instructions sent before the user content.'),
]

export const NODE_SPECS: Record<string, NodeSpec> = {
	prompt: {
		type: 'prompt',
		title: title('prompt'),
		group: groupOf('prompt'),
		purpose: purpose('prompt'),
		useWhen: 'Use for any fixed piece of text: a prompt, a template, a constant string to feed another node.',
		inputs: [],
		outputs: [port('output', 'text', 'The text typed into the box.')],
		fields: [field('text', 'longtext', 'Text', 'The literal text this node outputs.')],
		assistant: {
			role: 'You write the text this node should output. Keep it focused on what the user asked for.',
			chips: ['Write a short prompt for…', 'A constant value for…', 'A template with {{placeholders}}'],
		},
	},
	prompt_concat: {
		type: 'prompt_concat',
		title: title('prompt_concat'),
		group: groupOf('prompt_concat'),
		purpose: purpose('prompt_concat'),
		useWhen: 'Use to join a prefix, a main value and a suffix into one piece of text.',
		inputs: [port('prefix', 'text', 'Text placed before the main value.'), port('main', 'text', 'The main value.'), port('suffix', 'text', 'Text placed after the main value.')],
		outputs: [port('output', 'text', 'prefix + separator + main + separator + suffix.')],
		fields: [field('separator', 'text', 'Separator', 'Inserted between the joined parts.', undefined, ' ')],
		assistant: {
			role: 'You choose the separator used to join the three inputs.',
			chips: ['Join with a space', 'Join with a new line', 'No separator'],
		},
	},
	text_tool: {
		type: 'text_tool',
		title: title('text_tool'),
		group: groupOf('text_tool'),
		purpose: purpose('text_tool'),
		useWhen: 'Use for a no-AI text transform: splitting, replacing, encoding, case, counting, extracting.',
		inputs: [port('input', 'any', 'The main text.'), port('input2', 'any', 'A second text, used by tools that compare or append two values.')],
		outputs: [port('output', 'text', 'The transformed text.')],
		fields: [
			field('op', 'enum', 'Tool', 'Which text operation to run.', TEXT_TOOL_OP_IDS),
			field('a', 'text', 'Param A', 'First parameter the chosen tool needs (varies by tool, e.g. a pattern or separator).'),
			field('b', 'text', 'Param B', 'Second parameter the chosen tool needs (varies by tool).'),
		],
		assistant: {
			role: 'You pick one text tool (op) and its parameters (a, b) to do what the user asked, from the fixed list of tools.',
			chips: ['Extract e-mail addresses', 'Find and replace…', 'Convert to Title Case', 'Count words'],
			rules: ['Only use a tool id from the given list.'],
		},
	},
	http: {
		type: 'http',
		title: title('http'),
		group: groupOf('http'),
		purpose: purpose('http'),
		useWhen: 'Use to call a web API or fetch a page; the server makes the request (no CORS limits).',
		inputs: [
			port('url', 'text', 'Overrides the URL field when wired.'),
			port('body', 'any', 'Overrides the body field when wired.'),
			port('request', 'text', 'A captured request (cURL, raw HTTP, or "Copy as fetch") parsed at run time; overrides method/url/query/headers/body/auth when wired.'),
		],
		outputs: [port('output', 'any', 'Response text, or extracted readable text.')],
		fields: [
			field('method', 'enum', 'Method', 'HTTP method.', ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'], 'GET'),
			field('url', 'url', 'URL', 'The address to call.'),
			field('query', 'text', 'Query', 'Query string appended to the URL, e.g. a=1&b=2.'),
			field('headers', 'longtext', 'Headers', 'One "Name: value" header per line.'),
			field('body', 'longtext', 'Body', 'Request body, sent for POST/PUT/PATCH.'),
			field('auth', 'enum', 'Auth', 'Authorization style.', ['', 'bearer', 'basic']),
			field('authValue', 'text', 'Auth value', 'The token or user:password for the chosen auth style. Secret — never set or shown by AI.', undefined, undefined, false),
			field('authRef', 'text', 'Auth key', 'Saved key ref for the chosen auth style. Secret — never set or shown by AI.', undefined, undefined, false),
			field('extractText', 'boolean', 'Extract text', 'Read the readable text out of an HTML response instead of raw HTML.'),
			field('extract', 'enum', 'Read', 'With Extract text on: "full" = all page text; "article" = the main article (title, text, links); "selector" = each element matching Selector, as a table (columns text and Attribute).', ['full', 'article', 'selector'], 'full'),
			field('selector', 'text', 'Selector', 'For Read "selector": a CSS selector (tag, #id, .class, [attr], >, space, comma), e.g. "h2 a".'),
			field('attribute', 'text', 'Attribute', 'For Read "selector": also output this attribute of each match (e.g. href, src); links are made absolute.'),
		],
		assistant: {
			role: 'You configure one HTTP request: method, URL, query, headers and body.',
			chips: ['GET this URL', 'POST JSON to…', 'Add a bearer token field', 'Extract page text', 'Scrape the links with a CSS selector'],
			rules: ['Never write a real API key or token into headers or body; leave it for the user to fill in.'],
		},
	},
	download: {
		type: 'download',
		title: title('download'),
		group: groupOf('download'),
		purpose: purpose('download'),
		useWhen: 'Use to save a URL to a file on this machine.',
		inputs: [port('url', 'text', 'Overrides the URL field when wired.')],
		outputs: [port('output', 'any', 'The saved file path.')],
		fields: [
			field('url', 'url', 'URL', 'The file to download.'),
			field('fileName', 'text', 'File name', 'Name to save as; empty guesses one from the URL.'),
		],
		assistant: {
			role: 'You set the URL to download and, optionally, the file name to save it as.',
			chips: ['Download this URL', 'Name the file…'],
		},
	},
	net_tool: {
		type: 'net_tool',
		title: title('net_tool'),
		group: groupOf('net_tool'),
		purpose: purpose('net_tool'),
		useWhen: 'Use for a network diagnostic: ping, DNS, whois, port check, subnet math.',
		inputs: [port('target', 'text', 'Overrides the target field when wired.')],
		outputs: [port('output', 'text', 'The tool output.')],
		fields: [
			field('tool', 'enum', 'Tool', 'Which network tool to run.', NET_TOOL_IDS),
			field('target', 'text', 'Target', 'Host, IP, domain or CIDR the tool runs against.'),
			field('option', 'text', 'Option', 'Extra parameter some tools need (count, record type, ports…).'),
		],
		assistant: {
			role: 'You pick the network tool and its target/option.',
			chips: ['Ping this host', 'DNS lookup for…', 'Check if port 443 is open'],
		},
	},
	postgres: {
		type: 'postgres',
		title: title('postgres'),
		group: groupOf('postgres'),
		purpose: purpose('postgres'),
		useWhen: 'Superseded by "Database" (source: Built-in Postgres/SQLite/Postgres/DuckDB); never add this type, only old canvases may still have one.',
		inputs: [port('input', 'text', 'CSV/TSV to import, when mode is import.')],
		outputs: [port('output', 'text', 'Query result as text/CSV.')],
		fields: [
			field('mode', 'enum', 'Mode', 'Run SQL, or import CSV into a new table.', ['sql', 'import']),
			field('sql', 'sql', 'SQL', 'The statement to run (mode = sql).'),
			field('csv', 'longtext', 'CSV', 'Literal CSV used when nothing is wired into the input (mode = import).'),
			field('sourceUrl', 'url', 'Source URL', 'Fetch this CSV/TSV URL when nothing is wired in (mode = import).'),
		],
		assistant: {
			role: 'This node type is replaced by "Database"; suggest that instead of changing this one, unless it is already on the canvas.',
			chips: [],
			rules: ['Never invent a table or column name you were not given.'],
		},
		hidden: true,
	},
	text_ai: {
		type: 'text_ai',
		title: title('text_ai'),
		group: groupOf('text_ai'),
		purpose: purpose('text_ai'),
		useWhen: 'Use to transform text you already have (summarize, translate, rewrite, classify…), picked from a fixed list of jobs — not for writing new text from a blank prompt, which is generate_text.',
		inputs: [
			port('input', 'any', 'The text (or image/URL) to work on.'),
			port('model', 'model', 'Overrides the model field when wired.'),
			port('system', 'text', 'Overrides the system prompt field when wired.'),
			port('params', 'text', 'JSON overrides for temperature/maxTokens/thinking.'),
		],
		outputs: [port('output', 'text', 'The model’s answer.')],
		fields: [
			field('operation', 'enum', 'Operation', 'The canned job to run.', TEXT_AI_OP_IDS),
			field(
				'option',
				'text',
				'Option',
				'The operation’s one parameter — length/count/language/tone, e.g. "3 sentences", "Chinese", "friendly and short". Put it here, not in Extra instruction. Empty uses that operation’s own default (e.g. summarize defaults to "3 sentences"); "fix"/"Custom instruction" ignore it.'
			),
			field('instruction', 'longtext', 'Extra instruction', 'Added on top of the operation’s own prompt. For length/tone/language, use Option instead — Extra instruction can conflict with it.'),
			field('promptOverride', 'longtext', 'Prompt override', 'Replaces the generated job prompt entirely, when set.'),
			...llmFields(),
		],
		assistant: {
			role: 'You pick the operation and its option so the result matches what the user asked for, or write a custom instruction for "Custom instruction".',
			chips: ['Summarize in 3 sentences', 'Translate to…', 'Make it friendlier', 'Classify as…'],
		},
	},
	generate_text: {
		type: 'generate_text',
		title: title('generate_text'),
		group: groupOf('generate_text'),
		purpose: purpose('generate_text'),
		useWhen: 'Use to write new text from a prompt you type (optionally about an image) — the most general text/vision call; not for editing text you already have with a canned job, which is text_ai.',
		inputs: [
			port('input', 'any', 'Text, an image, or a URL to read.'),
			port('prompt', 'text', 'Overrides the prompt field when wired.'),
			port('model', 'model', 'Overrides the model field when wired.'),
			port('system', 'text', 'Overrides the system prompt field when wired.'),
			port('params', 'text', 'JSON overrides for temperature/maxTokens/thinking.'),
		],
		outputs: [port('output', 'text', 'The model’s reply.')],
		fields: [field('promptText', 'longtext', 'Prompt', 'What to ask the model, used when the prompt port is not wired. Supports {{vars}} (own var:<name> input ports).'), ...llmFields()],
		assistant: {
			role: 'You write the prompt this node sends to the model.',
			chips: ['Describe the input in detail', 'Write a caption', 'Answer: …'],
		},
	},
	chat: {
		type: 'chat',
		title: title('chat'),
		group: groupOf('chat'),
		purpose: purpose('chat'),
		useWhen: 'Use for one turn of a branching conversation; chain several to build multi-turn chat.',
		inputs: [
			port('parent', 'text', 'The previous turn, continuing the conversation.'),
			port('attach', 'any', 'An image attached to this turn.'),
			port('model', 'model', 'Overrides the model field when wired.'),
			port('system', 'text', 'Overrides the system prompt field when wired.'),
			port('params', 'text', 'JSON overrides for temperature/maxTokens/thinking.'),
		],
		outputs: [port('output', 'text', 'The assistant’s reply for this turn.')],
		fields: [field('userMessage', 'longtext', 'Message', 'What the user says in this turn. Supports {{vars}} (own var:<name> input ports).'), ...llmFields()],
		assistant: {
			role: 'You write the user message for this turn of the conversation.',
			chips: ['Ask it to…', 'Follow up about…'],
		},
	},
	model_source: {
		type: 'model_source',
		title: title('model_source'),
		group: groupOf('model_source'),
		purpose: purpose('model_source'),
		useWhen: 'Use to pick a model from a custom OpenAI-compatible endpoint (Ollama, OpenRouter, a local server) and output its id.',
		inputs: [],
		outputs: [
			port('model', 'model', 'The chosen model id, ready to wire into another node’s model port.'),
			port('modelId', 'text', 'The chosen model id as plain text.'),
			port('baseURL', 'text', 'The endpoint base URL as plain text.'),
		],
		fields: [
			field('baseURL', 'url', 'Base URL', 'The OpenAI-compatible /v1 endpoint to fetch models from.'),
			field('model', 'text', 'Model', 'The model id to output, chosen from the fetched list.'),
			field('filter', 'text', 'Filter', 'Only show fetched models whose id contains this text.'),
			field('kind', 'enum', 'For', 'What the chosen model is used for (informational only).', ['chat', 'image']),
			field('keyRef', 'text', 'Key', 'API key for the endpoint. Secret — never set or shown by AI.', undefined, undefined, false),
		],
		assistant: {
			role: 'You set the base URL and filter to find the right model for the user’s goal. You cannot fetch models yourself; say what to click.',
			chips: ['Use Ollama on this machine', 'Use OpenRouter', 'Filter to vision models'],
		},
	},
	jev: {
		type: 'jev',
		title: title('jev'),
		group: groupOf('jev'),
		purpose: purpose('jev'),
		useWhen: 'Use to turn free-form input into a yes/no, a choice among options, or a score, with probabilities.',
		inputs: [port('context', 'any', 'Background text the question is about.'), port('question', 'text', 'Overrides the question field when wired.'), port('input', 'any', 'Alternate input, e.g. an image to judge.')],
		outputs: [
			port('output', 'text', 'The chosen answer (label or score).'),
			port('probs', 'text', 'Probabilities per option, as JSON.'),
			port('final', 'text', 'Only emits on the winning branch (yes/no kind); use to gate downstream nodes.'),
			port('yes', 'any', 'Kind: yes/no only (the default) — the input passed through when the answer is yes; the other branch gets nothing.'),
			port('no', 'any', 'Kind: yes/no only (the default) — the input passed through when the answer is no; the other branch gets nothing.'),
		],
		fields: [
			field('kind', 'enum', 'Kind', 'Yes/no, multiple choice, or a score.', JEV_KIND_IDS),
			field('question', 'longtext', 'Question', 'The question to decide.'),
			field('options', 'longtext', 'Options', 'One option per line (choice), or one level per line, worst first (score).'),
			field('filter', 'boolean', 'Pre-filter', 'Run an extra filter pass (filterInstruction/filterModel) before deciding.'),
		],
		assistant: {
			role: 'You write the question and, for choice/score, the options/levels, so the decision matches the user’s goal.',
			chips: ['Is this about cats? (yes/no)', 'Pick a category…', 'Score the sentiment 1-5'],
		},
	},
	decision_switch: {
		type: 'decision_switch',
		title: title('decision_switch'),
		group: groupOf('decision_switch'),
		purpose: purpose('decision_switch'),
		useWhen: 'Use after a JEV decision (wire its probs or final/output into Decision) to route a value down exactly one output: yes/no, one of several options, or a score band.',
		inputs: [
			port('decision', 'any', 'The decision to route by: a JEV probs (JSON) or final/output value, or any yes/no/choice/score text.'),
			port('value', 'any', 'The value to route; defaults to the decision text itself when not wired.'),
		],
		outputs: [
			port('yes', 'any', 'Yes/no mode (default): emits when P(yes) is at or above the threshold.'),
			port('no', 'any', 'Yes/no mode (default): emits when P(yes) is below the threshold.'),
			port('unsure', 'any', 'Yes/no mode (default): emits instead of yes/no when within `margin` of the threshold (off when margin is 0).'),
			port('other', 'any', 'Choice mode only: emits when the decision matches none of the configured options.'),
		],
		fields: [
			field('mode', 'enum', 'Mode', 'Yes/no, choice, or score — or auto, which follows the shape of the decision.', ['auto', 'noul', 'choice', 'score']),
			field('threshold', 'number', 'Threshold', 'Yes/no mode: the P(yes) cutoff between yes and no (0-1).'),
			field('margin', 'number', 'Margin', 'Yes/no mode: how close to the threshold counts as "unsure" (0 = off).'),
			field('options', 'longtext', 'Options', 'Choice mode: one option per line; builds one output per option plus "other".'),
			field('bands', 'longtext', 'Bands', 'Score mode: one band per line, "name: upper bound" (the last band is open-ended).'),
		],
		assistant: {
			role: 'You set the mode (or leave it on auto) and its own fields (threshold/margin, options, or bands) so the right branch fires.',
			chips: ['Route by yes/no at 0.5', 'One output per option', 'Low/mid/high score bands'],
			rules: [
				'Choice mode\'s real outputs are not "yes"/"no"/"other" alone: it is one `opt:<slug-of-the-option-text>` port per line of Options (lower-cased, non-letters/digits to "_"), plus the fixed "other" — e.g. options "Short\\nFormal" gives `opt:short`, `opt:formal`, `other`. Wire by that slug.',
				'Score mode\'s outputs are one `band:<slug-of-the-band-name>` port per line of Bands, the same slug rule.',
				'To route the original input (not just the decision label) through the chosen branch, wire it into this card\'s own `value` input too — each chosen output then carries `value`, not the decision text.',
			],
		},
	},
	load_image: {
		type: 'load_image',
		title: title('load_image'),
		group: groupOf('load_image'),
		purpose: purpose('load_image'),
		useWhen: 'Use to bring an image onto the canvas from a URL, a paste, or a drag-and-drop.',
		inputs: [port('url', 'text', 'Overrides the Image URL field when wired — a data URL, an absolute http(s) URL, or a same-origin path.')],
		outputs: [port('output', 'image', 'The loaded image.')],
		fields: [
			field('imageUrl', 'url', 'Image URL', 'The image to load (URL or data URL).'),
			field('source', 'text', 'Source', 'How the image arrived (upload, url, paste, drop); informational.'),
		],
		assistant: {
			role: 'You set the image URL for this node.',
			chips: ['Load this image URL'],
		},
	},
	camera: {
		type: 'camera',
		title: title('camera'),
		group: groupOf('camera'),
		purpose: purpose('camera'),
		useWhen: 'Use to capture a photo from the webcam at run time; no fields to set.',
		inputs: [],
		outputs: [port('output', 'image', 'The captured photo.')],
		fields: [],
		assistant: {
			role: 'This node has no fields the AI can set; say so and suggest what to wire it into.',
			chips: [],
		},
	},
	capture: {
		type: 'capture',
		title: title('capture'),
		group: groupOf('capture'),
		purpose: purpose('capture'),
		useWhen: 'Use for a drawable area the user sketches on, captured as an image; no fields to set.',
		inputs: [],
		outputs: [port('output', 'image', 'A snapshot of what was drawn.')],
		fields: [],
		assistant: {
			role: 'This node has no fields the AI can set; say so and suggest what to wire it into.',
			chips: [],
		},
	},
	crop: {
		type: 'crop',
		title: title('crop'),
		group: groupOf('crop'),
		purpose: purpose('crop'),
		useWhen: 'Use to crop an image to an aspect ratio, or a custom box in percent.',
		inputs: [port('image', 'image', 'The image to crop.')],
		outputs: [port('output', 'image', 'The cropped image.')],
		fields: [
			field('aspect', 'enum', 'Shape', 'Aspect ratio, or Custom for a manual box.', ['Custom', '1:1', '4:3', '3:2', '16:9', '9:16', '3:4']),
			field('x', 'number', 'X %', 'Left edge of the custom box, in percent (Custom only).'),
			field('y', 'number', 'Y %', 'Top edge of the custom box, in percent (Custom only).'),
			field('w', 'number', 'W %', 'Width of the custom box, in percent (Custom only).'),
			field('h', 'number', 'H %', 'Height of the custom box, in percent (Custom only).'),
		],
		assistant: {
			role: 'You pick the aspect ratio, or the custom box percentages.',
			chips: ['Crop to square', 'Crop to 16:9', 'Crop the top-left quarter'],
		},
	},
	image_resize: {
		type: 'image_resize',
		title: title('image_resize'),
		group: groupOf('image_resize'),
		purpose: purpose('image_resize'),
		useWhen: 'Use to resize an image by a percent scale, a target width/height (keeping ratio), or exact dimensions.',
		inputs: [port('image', 'image', 'The image to resize.')],
		outputs: [port('output', 'image', 'The resized image.')],
		fields: [
			field('mode', 'enum', 'Mode', 'How value/value2 are interpreted.', ['fit', 'exact', 'scale', 'width', 'height']),
			field('value', 'number', 'Value', 'Width (fit/exact), scale % (scale), width px (width), or height px (height).'),
			field('value2', 'number', 'Value 2', 'Height, used by fit and exact.'),
		],
		assistant: {
			role: 'You pick the resize mode and its value(s).',
			chips: ['Resize to 1024px wide', 'Scale to 50%', 'Fit inside 800x600'],
		},
	},
	image_filter: {
		type: 'image_filter',
		title: title('image_filter'),
		group: groupOf('image_filter'),
		purpose: purpose('image_filter'),
		useWhen: 'Use to tweak brightness/contrast/colour, or apply a film-look preset, to one image.',
		inputs: [port('image', 'image', 'The image to filter.')],
		outputs: [port('output', 'image', 'The filtered image.')],
		fields: [
			field('preset', 'enum', 'Preset', 'A ready-made look; sets several sliders at once.', FILTER_PRESET_NAMES),
			field('brightness', 'number', 'Brightness', 'Percent, 100 = unchanged.'),
			field('contrast', 'number', 'Contrast', 'Percent, 100 = unchanged.'),
			field('saturate', 'number', 'Saturation', 'Percent, 100 = unchanged.'),
			field('hue', 'number', 'Hue', 'Degrees of hue rotation.'),
			field('grayscale', 'number', 'Grayscale', 'Percent, 0 = colour, 100 = fully grey.'),
			field('sepia', 'number', 'Sepia', 'Percent sepia tone.'),
			field('invert', 'number', 'Invert', 'Percent colour inversion.'),
			field('blur', 'number', 'Blur', 'Blur radius in pixels.'),
			field('rotate', 'number', 'Rotate', 'Degrees to rotate the image.'),
			field('flipX', 'boolean', 'Flip horizontal', 'Mirror left-right.'),
			field('flipY', 'boolean', 'Flip vertical', 'Mirror top-bottom.'),
		],
		assistant: {
			role: 'You pick a preset, or set individual sliders, to get the look the user asked for.',
			chips: ['Black & white', 'Warm film look', 'More contrast'],
		},
	},
	image_tool: {
		type: 'image_tool',
		title: title('image_tool'),
		group: groupOf('image_tool'),
		purpose: purpose('image_tool'),
		useWhen: 'Use for a single-image utility: info, format conversion, pixelate, border, round corners, watermark, pad to square, data URL, film look.',
		inputs: [port('image', 'image', 'The image to process.')],
		outputs: [port('output', 'any', 'The processed image (most tools); the "info" tool\'s own text instead.')],
		fields: [
			field('tool', 'enum', 'Tool', 'Which image tool to run.', IMAGE_TOOL_IDS),
			field('a', 'text', 'Param A', 'First parameter the chosen tool needs.'),
			field('b', 'text', 'Param B', 'Second parameter the chosen tool needs.'),
		],
		assistant: {
			role: 'You pick the tool and its parameters.',
			chips: ['Pixelate it', 'Add a white border', 'Round the corners', 'Convert to webp'],
		},
	},
	adjust: {
		type: 'adjust',
		title: title('adjust'),
		group: groupOf('adjust'),
		purpose: purpose('adjust'),
		useWhen: 'Legacy node; prefer Filter for new work. Use only if the canvas already has one.',
		inputs: [port('image', 'image', 'The image to adjust.')],
		outputs: [port('output', 'image', 'The adjusted image.')],
		fields: [
			field('brightness', 'number', 'Brightness', 'Slider, -50..50.'),
			field('contrast', 'number', 'Contrast', 'Slider, -50..50.'),
			field('saturation', 'number', 'Saturation', 'Slider, -50..50.'),
		],
		assistant: {
			role: 'You set brightness/contrast/saturation. Prefer suggesting the Filter node instead for new work.',
			chips: ['More contrast', 'Less saturated'],
		},
		hidden: true,
	},
	image_gen: {
		type: 'image_gen',
		title: title('image_gen'),
		group: groupOf('image_gen'),
		purpose: purpose('image_gen'),
		useWhen: 'Use to generate new images from a text prompt with an image model (Google, OpenAI, OpenRouter, or a custom URL).',
		inputs: [
			port('prompt', 'text', 'Overrides the prompt field when wired.'),
			port('image', 'image', 'A reference image for image-to-image.'),
			port('model', 'model', 'Overrides the model field when wired.'),
			port('system', 'text', 'Overrides the system prompt field when wired.'),
			port('params', 'text', 'JSON overrides for temperature/maxTokens/thinking.'),
		],
		outputs: [port('output', 'image', 'The first generated image.'), port('images', 'text', 'All generated image URLs, as JSON.')],
		fields: [
			field('prompt', 'longtext', 'Prompt', 'What to generate. Supports {{vars}} (own var:<name> input ports).'),
			field('n', 'number', 'Count', 'How many images to generate (1, 2 or 4).'),
			field('size', 'enum', 'Size', 'Output image size.', ['1024x1024', '1536x1024', '1024x1536', 'auto']),
			field('negative', 'text', 'Negative prompt', 'What to avoid showing.'),
			field('seed', 'number', 'Seed', 'Fixed seed for reproducible results; empty is random.'),
			field('model', 'model', 'Model', 'The image model to call.'),
		],
		assistant: {
			role: 'You write the prompt (and negative prompt, size, count) for the image this node should generate.',
			chips: ['A photo of…', 'An illustration of…, square', 'Generate 4 variations'],
		},
	},
	number: {
		type: 'number',
		title: title('number'),
		group: groupOf('number'),
		purpose: purpose('number'),
		useWhen: 'Legacy constant-number node; prefer Prompt or a DataPipe value for new work.',
		inputs: [],
		outputs: [port('output', 'number', 'The number.')],
		fields: [field('value', 'number', 'Value', 'The constant number.')],
		assistant: {
			role: 'You set the constant value.',
			chips: ['Set to…'],
		},
		hidden: true,
	},
	random: {
		type: 'random',
		title: title('random'),
		group: groupOf('random'),
		purpose: purpose('random'),
		useWhen: 'Use to pick a random number, or a random item from a list.',
		inputs: [port('list', 'any', 'Overrides the list field when wired.'), port('a', 'any', 'Overrides the low bound (number mode).'), port('b', 'any', 'Overrides the high bound (number mode).')],
		outputs: [port('output', 'text', 'The random result.')],
		fields: [
			field(
				'mode',
				'enum',
				'Mode',
				'What to randomize: a number in a range, one/several picks from the list, a shuffled list, a coin flip (heads/tails), a dice roll (1..sides, "a" = sides, default 6), a UUID, a password (length = "a", default 16), or a hex colour.',
				['number', 'pick', 'shuffle', 'coin', 'dice', 'uuid', 'password', 'color']
			),
			field('a', 'text', 'Low / n/a', 'Low bound (number mode); dice sides (dice mode); password length (password mode); unused otherwise.'),
			field('b', 'text', 'High / n/a', 'High bound for number mode; unused otherwise.'),
			field('list', 'longtext', 'List', 'One item per line, for pick/shuffle mode.'),
		],
		assistant: {
			role: 'You set the mode and its parameters (range, or list).',
			chips: ['Random number 1-100', 'Pick one of…', 'Shuffle this list', 'Flip a coin', 'Roll a 20-sided die', 'Generate a UUID', 'A 16-character password'],
		},
	},
	if: {
		type: 'if',
		title: title('if'),
		group: groupOf('if'),
		purpose: purpose('if'),
		useWhen: 'Use to route a value down one of two branches based on a condition. For else-if, wire another If into "else" (a chain of Ifs).',
		inputs: [port('input', 'any', 'The value to test and pass through.'), port('test', 'any', 'When wired, the condition tests this value instead of the input; the input is still what is passed on.')],
		outputs: [port('then', 'any', 'Emits the input when the condition is true.'), port('else', 'any', 'Emits the input when the condition is false.')],
		fields: [
			field('condition', 'enum', 'Condition', 'How the input is compared to the operand. Number tests (gt, gte, lt, lte, between) read "1,200" as 1200; equals compares numbers as numbers ("5" equals "5.0").', ['truthy', 'empty', 'equals', 'not_equals', 'contains', 'starts', 'ends', 'regex', 'gt', 'gte', 'lt', 'lte', 'between', 'is_image', 'is_json']),
			field('operand', 'text', 'Operand', 'The value to compare the input against; for "between", "min,max".'),
		],
		assistant: {
			role: 'You pick the condition and operand for this branch.',
			chips: ['If it contains…', 'If it equals…', 'If empty'],
			rules: [
				'Else-if: there is no separate card. Wire the "else" output into the "input" of a second If with the next condition, and so on.',
				'The untaken branch stops: cards after it do not run. To continue with whichever branch ran, join both branches in a Merge card.',
			],
		},
	},
	logic: {
		type: 'logic',
		title: title('logic'),
		group: groupOf('logic'),
		purpose: purpose('logic'),
		useWhen: 'Use to combine two boolean inputs (or negate one) with and/or/not/xor/nand.',
		inputs: [port('a', 'any', 'First boolean-ish input.'), port('b', 'any', 'Second input; unused for not.')],
		outputs: [port('output', 'text', 'true or false.')],
		fields: [field('op', 'enum', 'Operator', 'The boolean operator.', ['and', 'or', 'not', 'xor', 'nand'])],
		assistant: {
			role: 'You pick the boolean operator.',
			chips: ['AND', 'OR', 'NOT'],
		},
	},
	for_each: {
		type: 'for_each',
		title: title('for_each'),
		group: groupOf('for_each'),
		purpose: purpose('for_each'),
		useWhen: 'Use to run the rest of the graph once per item in a list (or once per row of a table), then collect the results — as lines, joined text, a JSON array, or added back onto the table as a new column.',
		inputs: [port('list', 'any', 'The list (or table) to iterate; split by the separator, or by rows for "table rows". Not used in "range" mode.'), port('result', 'any', 'Wire the per-item result back in here.')],
		outputs: [port('item', 'text', 'The current item (for "table rows", the row as a JSON object); "table rows" also has one `row:<column>` output per column.'), port('output', 'text', 'The collected results, per "Collect".')],
		fields: [
			field('split', 'enum', 'Split by', 'How the list field is split into items; "range" loops over whole numbers, "rows" loops over a table\'s rows (header kept).', ['lines', 'separator', 'paragraphs', 'json', 'regex', 'range', 'rows']),
			field('separator', 'text', 'Separator', 'Custom split separator.'),
			field('rangeFrom', 'number', 'From', 'Range mode: the first number (included).'),
			field('rangeTo', 'number', 'To', 'Range mode: the last number (included).'),
			field('rangeStep', 'number', 'Step', 'Range mode: the step, e.g. 2 or -1; never 0.'),
			field('joiner', 'text', 'Join with', 'How results are joined back together, used by Collect: "joined".'),
			field('collect', 'enum', 'Collect', 'How the per-item results become the output: separate lines, joined with "Join with", a JSON array, or added as a new column onto the original table (needs Split: table rows).', ['lines', 'joined', 'json', 'table']),
			field('resultColumn', 'text', 'Result column', 'Collect: "table" only — the new column\'s name; an existing column of that name is overwritten.'),
			field('noResult', 'enum', 'No result', 'What happens to an item whose body never wires back to "result" (Collect: "table" always keeps the row, with an empty cell).', ['skip', 'keep', 'error']),
		],
		assistant: {
			role: 'You set how the list is split and how the results are collected back.',
			chips: ['One per line', 'Comma separated', 'Numbers 1 to 10', 'Loop over table rows, add a column'],
			rules: [
				'For a CSV/table input (e.g. rows from Read from or Table view), use Split: "table rows" and Collect: "table" — not "lines", which treats the header as the first item.',
				'Split: "table rows" also gives one `row:<column>` output per column of the table (lower-cased, non-letters/digits to "_"), each the current row\'s value for that column — wire a specific column straight into the loop body instead of parsing `item`\'s JSON.',
			],
		},
	},
	while: {
		type: 'while',
		title: title('while'),
		group: groupOf('while'),
		purpose: purpose('while'),
		useWhen: 'Use to repeat the loop body while a condition on the current value holds (e.g. keep doubling while below 1000), when the number of passes is not known up front. For a known list or number range, use for_each.',
		inputs: [port('initial', 'any', 'The start value; tested before the first pass.'), port('result', 'any', 'Wire the end of the loop body back in here: it becomes the next value.')],
		outputs: [
			port('value', 'text', 'The current value, fed into the loop body on each pass.'),
			port('iteration', 'number', 'The pass number (1, 2, …), fed into the loop body on each pass.'),
			port('output', 'text', 'The value when the loop ended.'),
			port('count', 'number', 'How many passes ran.'),
		],
		fields: [
			field('condition', 'enum', 'Condition', 'The loop runs while the current value meets this condition (same conditions as If).', ['truthy', 'empty', 'equals', 'not_equals', 'contains', 'starts', 'ends', 'regex', 'gt', 'gte', 'lt', 'lte', 'between', 'is_image', 'is_json'], 'lt'),
			field('operand', 'text', 'Operand', 'The value the condition compares against.', undefined, '10'),
			field('maxIterations', 'number', 'Max iterations', 'Safety limit: the loop ends after this many passes even if the condition still holds (default 100, at most 10000).', undefined, 100),
			field('noResult', 'enum', 'No result', 'What a pass whose body reaches no result does: "stop" ends the loop (like break), "error" fails.', ['stop', 'error'], 'stop'),
		],
		assistant: {
			role: 'You set the loop condition and its safety limit.',
			chips: ['While below 100', 'Until it contains "done"', 'At most 10 passes'],
			rules: [
				'Wire value → (body cards) → result. The condition is tested on the start value first, then on each body result.',
				'To end the loop early from inside the body, route through an If and leave one branch unwired (No result: "stop").',
			],
		},
	},
	router: {
		type: 'router',
		title: title('router'),
		group: groupOf('router'),
		purpose: purpose('router'),
		useWhen: 'Legacy node: copies one input to each of several numbered outputs. To pick one branch, use if or decision_switch.',
		inputs: [port('input', 'any', 'The value to copy.')],
		outputs: [port('out_0', 'any', 'Output slot 0.'), port('out_1', 'any', 'Output slot 1.'), port('out_2', 'any', 'Output slot 2.')],
		fields: [field('outputCount', 'number', 'Outputs', 'How many output slots this node has.')],
		assistant: {
			role: 'You set how many output slots this router has.',
			chips: ['3 outputs'],
		},
		hidden: true,
	},
	code: {
		type: 'code',
		title: title('code'),
		group: groupOf('code'),
		purpose: purpose('code'),
		useWhen: 'Use when no other node does the transform: a small custom function with your own inputs/outputs.',
		// Real port ids are `in1`..`in20` and `output`,`out2`..`out20` — stable regardless of the
		// variable names in code — sized by the `inputCount`/`outputCount` fields (1-20 each;
		// default 2 inputs, 1 output). Only the default-size ports are listed here; wiring
		// `in3`..`in20`/`out2`..`out20` is still valid once the node's own Input/Output count is
		// raised (see `DYNAMIC_PORTS`).
		inputs: [port('in1', 'any', 'Input 1 (variable name set by Input names, default "a").'), port('in2', 'any', 'Input 2 (default "b").')],
		outputs: [port('output', 'any', 'Output 1 (variable name set by Output names, default "output").')],
		fields: [
			field('lang', 'enum', 'Language', 'The language this code runs in.', ['ts', 'js', 'py']),
			field('code', 'code', 'Code', 'The function body: read the named inputs, return the named outputs.'),
			field('inputCount', 'number', 'Input count', 'How many input ports this node has (1-20): in1, in2, …'),
			field('outputCount', 'number', 'Output count', 'How many output ports this node has (1-20): output, out2, …'),
			field('timeoutSec', 'number', 'Timeout (s)', 'The run stops with an error after this many seconds (default 10; Python\'s one-time runtime download does not count).', undefined, 10),
			// wire: false — the card stores these as a `string[]` (one name per port), not the
			// comma-separated string this spec describes for the AI; wiring a plain text value in
			// would corrupt that array. Revisit if/when the AI-facing shape and the stored shape
			// are unified.
			field('inputNames', 'text', 'Input names', 'Comma-separated variable names for the input ports (in1, in2, …), read as arguments in code; default a, b, c…', undefined, undefined, false),
			field('outputNames', 'text', 'Output names', 'Comma-separated variable names for the output ports (output, out2, …), returned from code; default matches the port id.', undefined, undefined, false),
			// M2: declared schemas (wire: false — they are the card's own contract, not values
			// another card can supply). `inputSchema` names the columns the FIRST input's table
			// must have ("name:type, …"); the wire guard checks it when a wire is dropped on in1.
			// `outputSchema` is the frame schema the code promises; the fixture run compares its
			// actual output against it column by column.
			field('inputSchema', 'text', 'Input schema', 'Declared column constraints for the first input, "name:type, name:type" (types: number/text/boolean). A wire whose source frame lacks these columns is refused.', undefined, undefined, false),
			field('outputSchema', 'text', 'Output schema', 'Declared frame schema of the first output, "name:type, name:type". The fixture run compares against it; a first clean run bootstraps it from the actual frame.', undefined, undefined, false),
		],
		assistant: {
			role: 'You write the code for this node: a small TypeScript/JavaScript/Python function matching the input/output count.',
			chips: ['Parse this JSON and pick a field', 'Compute…', 'Combine the two inputs'],
			rules: [
				'The code must only use its declared inputs and return its declared outputs; no network or file access.',
				'Wire ports are `in1`, `in2`, … and `output`, `out2`, … (never `a`/`b`/`c`/`d`), sized by Input count/Output count; the code itself reads/returns the variable names from Input names/Output names (default a, b, c… / output, out2…).',
				'The code must return (TS/JS) or assign (Python) a value: a run that produces no output at all is an error.',
			],
		},
	},
	subgraph: {
		type: 'subgraph',
		title: title('subgraph'),
		group: groupOf('subgraph'),
		purpose: purpose('subgraph'),
		useWhen: 'Not addable directly: created by packing a group of nodes into a box. The AI should never add one.',
		inputs: [],
		outputs: [],
		// wire: false — the box title is only read for display (the heading rename control
		// edits it directly); execute()/getOutputInfo() never read it, so a wired override
		// would have no visible effect.
		fields: [field('title', 'text', 'Title', 'Label shown on the box.', undefined, undefined, false)],
		assistant: {
			role: 'This node is a packed group; its contents are the nodes it wraps, not fields to fill here.',
			chips: [],
		},
		hidden: true,
	},
	output: {
		type: 'output',
		title: title('output'),
		group: groupOf('output'),
		purpose: purpose('output'),
		useWhen: 'Use as the last node of a chain, to show the result (text, image, Markdown, Mermaid, JSON, or a link).',
		inputs: [port('input', 'any', 'Whatever reaches this node is shown.')],
		outputs: [port('output', 'any', 'Passes the input straight through.')],
		fields: [field('kind', 'enum', 'Show as', 'How to render the input.', ['auto', 'text', 'markdown', 'mermaid', 'image', 'url', 'json'])],
		assistant: {
			role: 'You pick how the incoming value should be rendered.',
			chips: ['Show as Markdown', 'Show as an image', 'Auto-detect'],
		},
	},
	save: {
		type: 'save',
		title: title('save'),
		group: groupOf('save'),
		purpose: purpose('save'),
		useWhen: 'Use to write text or an image reaching this node to a file on this machine.',
		inputs: [port('input', 'any', 'The value to save.')],
		outputs: [port('output', 'text', 'The saved file path.')],
		fields: [
			field('fileName', 'text', 'File name', 'Name to save as. {{date}}, {{name}} (the card feeding this one), and {{index}} are filled in.'),
			field('mode', 'enum', 'Mode', 'new file (suffixed on a name collision) / overwrite (always the same path) / append (adds one line/row per run).', ['new', 'overwrite', 'append']),
		],
		assistant: {
			role: 'You set the file name to save as, and the mode: "new" for a one-off result, "append" for a growing log, "overwrite" to always replace the same file.',
			chips: ['Save as result.txt', 'Save as output.png', 'Append to a daily log'],
		},
	},
	table: {
		type: 'table',
		title: title('table'),
		group: groupOf('table'),
		purpose: purpose('table'),
		useWhen: 'Use for one table step: filter, sort, add a column, join, summarise, etc. Chain several DataPipe nodes for a multi-step pipeline (one operation per node).',
		inputs: [tablePort('data', 'The input table.'), tablePort('extra', 'A second table, used by append/lookup/newcol.')],
		outputs: [tablePort('output', 'The transformed table.')],
		fields: [
			field('text', 'longtext', 'Table text', 'Literal input table, used when the data port is not wired. Any table-text form works (CSV/TSV/semicolon/JSON/Markdown); auto-detected.'),
			field('format', 'enum', 'Format', 'Unused (WP26): every table is read auto-detected now. Kept only so an old canvas still loads.', ['auto', 'csv', 'tsv']),
			field('op', 'enum', 'Operation', 'Which single table operation this step runs. See the operation list below for each op’s own parameters.', TABLE_OP_IDS),
			field('columns', 'text', 'Columns', 'Comma-separated column names (op-dependent).'),
			field('column', 'text', 'Column', 'A single column name, or a comma list of group/row columns (op-dependent).'),
			field('as', 'text', 'As', 'Condition/order/convert-to/fill-with/join-kind/summary value (op-dependent enum; see the operation list).'),
			field('expr', 'text', 'Formula', 'A small formula, e.g. upper(name) or round(score * 1.2, 1) (formula/newcol ops).'),
			field('sep', 'text', 'Separator', 'Separator used by split/concat (op-dependent).'),
			field('pattern', 'text', 'Pattern', 'A regular expression, or a JSON mapping array (regexp/replace/case ops).'),
			field('with', 'text', 'Value', 'A literal value, count, bucket size/edges, or second/group key (op-dependent).'),
			field('name', 'text', 'New name', 'Name for a new or renamed column (op-dependent).'),
			field('columns2', 'text', 'Columns 2', 'A second comma list of column names (unpivot’s value columns).'),
			field('totals', 'boolean', 'Add totals', 'Pivot only: add a totals row and column.'),
		],
		assistant: {
			role: 'You configure one DataPipe step: choose the operation and fill only the parameters that operation needs. Read the operation list for exactly which of columns/column/as/expr/sep/pattern/with/name apply, and what values "as" accepts for that op.',
			chips: ['Keep rows where…', 'Total per group', 'Sort by…', 'Clean up numbers'],
			rules: [
				'Set only the fields the chosen operation actually uses; leave the rest untouched.',
				'Only use column names that exist in the input, when known.',
				'If the user asks for several steps, say so in `needs` (another DataPipe node) rather than cramming multiple operations into one.',
			],
		},
	},
	chart: {
		type: 'chart',
		title: title('chart'),
		group: groupOf('chart'),
		purpose: purpose('chart'),
		useWhen: 'Use to draw a chart (bar, line, area, scatter, pie, histogram, heatmap, …) from a table; usually the last step after a DataPipe.',
		inputs: [tablePort('data', 'The table to chart.')],
		outputs: [port('output', 'image', 'A PNG of the chart.')],
		fields: [
			field('text', 'longtext', 'Table text', 'Literal input table, used when the data port is not wired. Any table-text form works (CSV/TSV/semicolon/JSON/Markdown); auto-detected.'),
			field('kind', 'enum', 'Kind', 'Chart type.', CHART_KIND_IDS),
			field('xCol', 'text', 'X column', 'Column used for the category/x axis.'),
			field('yCol', 'text', 'Y column(s)', 'Comma-separated column(s) to plot; one series per column.'),
			field('series', 'text', 'Split by', 'Split into one series per distinct value of this column ("long" data).'),
			field('aggregate', 'enum', 'Summary', 'Combine rows sharing the same x (and split) before drawing.', ['none', 'sum', 'avg', 'count', 'min', 'max']),
			field('stack', 'boolean', 'Stack', 'Stack bar/area series on top of each other.'),
			field('dualScale', 'boolean', 'Dual axis', 'With 2+ series, plot the first on the left axis and the rest on the right.'),
			field('sort', 'enum', 'Sort', 'Order categories by x, or by value.', ['none', 'x', 'value-asc', 'value-desc']),
			field('top', 'number', 'Top N', 'Keep only the top N categories by value (0 = all).'),
			field('otherRow', 'boolean', 'Other', 'Sum whatever Top N drops into a trailing "Other" category, instead of dropping it.'),
			field('bins', 'number', 'Bins', 'Histogram bucket count.'),
			field('title', 'text', 'Title', 'Chart title.'),
			field('xLabel', 'text', 'X label', 'X axis label.'),
			field('yLabel', 'text', 'Y label', 'Y axis label.'),
			field('labels', 'boolean', 'Data labels', 'Show a value label on each mark.'),
			field('smooth', 'boolean', 'Smooth', 'Smooth the line/area curve.'),
		],
		assistant: {
			role: 'You pick the chart kind and x/y columns from the input table’s headers.',
			chips: ['Bar chart of…', 'Line chart over time', 'Pie chart of…', 'Histogram of…', 'Scatter of… vs …'],
			rules: ['Only use column names that exist in the input, when known.'],
		},
	},
	// M5: the chart atomic family (docs/refactor/atomic-catalog.md's M5 section) —
	// one visual mapping each, converged parameter set (≤6: text/x/y/agg/title).
	chart_line: {
		type: 'chart_line',
		title: title('chart_line'),
		group: groupOf('chart_line'),
		purpose: purpose('chart_line'),
		useWhen: 'Use to draw a line chart (a trend over x) from a table; usually the last step after a DataPipe.',
		inputs: [tablePort('data', 'The table to chart.')],
		outputs: [port('output', 'text', 'The prepared chart data as JSON.')],
		fields: [
			// The text fallback is a literal field, never wired (same rule as the chart card's own text).
			field('text', 'longtext', 'Table text', 'Literal input table, used when the data port is not wired.', undefined, undefined, false),
			field('x', 'text', 'X column', 'Column for the x axis.'),
			field('y', 'text', 'Y column(s)', 'Comma-separated column(s); one series each.'),
			field('agg', 'enum', 'Summary', 'Combine rows sharing the same x before drawing (none = raw, binned when over the point cap).', [...CHART_ATOMIC_AGGS]),
			field('title', 'text', 'Title', 'Chart title.'),
		],
		assistant: {
			role: 'You pick the x/y columns from the input table’s headers for a line chart.',
			chips: ['Line chart of…', 'Trend over time'],
			rules: ['Only use column names that exist in the input, when known.'],
		},
	},
	chart_bar: {
		type: 'chart_bar',
		title: title('chart_bar'),
		group: groupOf('chart_bar'),
		purpose: purpose('chart_bar'),
		useWhen: 'Use to draw a bar chart (categories compared side by side) from a table; usually the last step after a DataPipe.',
		inputs: [tablePort('data', 'The table to chart.')],
		outputs: [port('output', 'text', 'The prepared chart data as JSON.')],
		fields: [
			field('text', 'longtext', 'Table text', 'Literal input table, used when the data port is not wired.', undefined, undefined, false),
			field('x', 'text', 'X column', 'Category column (one bar per distinct value).'),
			field('y', 'text', 'Y column(s)', 'Comma-separated column(s); one series each.'),
			field('agg', 'enum', 'Summary', 'Aggregate applied to each category (bars always aggregate — a wide table can never become thousands of bars).', CHART_ATOMIC_AGGS.filter((a) => a !== 'none')),
			field('title', 'text', 'Title', 'Chart title.'),
		],
		assistant: {
			role: 'You pick the x/y columns from the input table’s headers for a bar chart.',
			chips: ['Bar chart of…', 'Compare … by …'],
			rules: ['Only use column names that exist in the input, when known.'],
		},
	},
	chart_pie: {
		type: 'chart_pie',
		title: title('chart_pie'),
		group: groupOf('chart_pie'),
		purpose: purpose('chart_pie'),
		useWhen: 'Use to draw a pie chart (shares of a whole) from a table; usually the last step after a DataPipe.',
		inputs: [tablePort('data', 'The table to chart.')],
		outputs: [port('output', 'text', 'The prepared chart data as JSON.')],
		fields: [
			field('text', 'longtext', 'Table text', 'Literal input table, used when the data port is not wired.', undefined, undefined, false),
			field('x', 'text', 'Category column', 'Column whose distinct values become the slices.'),
			field('y', 'text', 'Y column', 'Value column aggregated per slice (the first one is used).'),
			field('agg', 'enum', 'Summary', 'Aggregate applied to each slice (slices always aggregate — the tail folds into “Other”).', CHART_ATOMIC_AGGS.filter((a) => a !== 'none')),
			field('title', 'text', 'Title', 'Chart title.'),
		],
		assistant: {
			role: 'You pick the category/value columns from the input table’s headers for a pie chart.',
			chips: ['Pie chart of…', 'Share of … by …'],
			rules: ['Only use column names that exist in the input, when known.'],
		},
	},
	profile: {
		type: 'profile',
		title: title('profile'),
		group: groupOf('profile'),
		purpose: purpose('profile'),
		useWhen: 'Use to see what is in a table before working on it: column types, fill rate, distinct values, min/max/mean and a histogram.',
		inputs: [tablePort('data', 'The table to profile.')],
		outputs: [tablePort('output', 'One row per column: type, filled %, empty count, distinct count, min/max, mean, top values.')],
		fields: [
			field('text', 'longtext', 'Table text', 'Literal input table, used when the data port is not wired. Any table-text form works (CSV/TSV/semicolon/JSON/Markdown); auto-detected.'),
		],
		assistant: {
			role: 'This node has nothing to configure beyond the input table; suggest it to inspect data before other DataPipe steps.',
			chips: ['What is in this table?', 'Show column types and histograms'],
		},
	},
	database: {
		type: 'database',
		title: title('database'),
		group: groupOf('database'),
		purpose: purpose('database'),
		useWhen:
			'Use to run full SQL (read, write, DDL, transactions) against a SQLite file, the built-in Postgres, or an external Postgres/DuckDB database.',
		inputs: [
			port('sql', 'text', 'Overrides the sql field when wired.'),
			tablePort('rows', 'Rows to load into a table (target table + mode below). Any table-text form works, auto-detected.'),
		],
		outputs: [tablePort('output', 'Query result.'), port('schema', 'text', 'The database’s table/column schema, as JSON.')],
		fields: [
			field('source', 'enum', 'Source', 'Which database to use.', ['sqlite', 'pglite', 'postgres', 'duckdb']),
			field('sql', 'sql', 'SQL', 'The statement(s) to run against the selected database.'),
			field('conn', 'json', 'Connection', 'Postgres/DuckDB connection settings (JSON; never a raw password).', undefined, undefined, false),
			field('targetTable', 'text', 'Target table', 'Where to load the wired rows input (Postgres/DuckDB only).'),
			field(
				'loadMode',
				'enum',
				'Load mode',
				'How wired rows are loaded into the target table.',
				['insert', 'upsert', 'replace']
			),
			field('upsertKey', 'text', 'Key column', 'The column to match on for "upsert on key".'),
		],
		assistant: {
			role: 'You write the SQL query, using only the tables/columns given in the context (never invent names). Match the dialect of the selected source (SQLite/Postgres/DuckDB).',
			chips: ['Select all from…', 'Count rows in…', 'Join … and …', 'Create a table for…'],
			rules: [
				'Only reference tables and columns that appear in the database’s own schema context.',
				'Never write a password or connection string; connections are configured in the card, not by you.',
			],
		},
	},
	openrouter: {
		type: 'openrouter',
		title: title('openrouter'),
		group: groupOf('openrouter'),
		purpose: purpose('openrouter'),
		useWhen: 'Use to pick a free OpenRouter model id to wire into another node’s model port.',
		inputs: [],
		outputs: [port('output', 'text', 'The chosen model id.')],
		fields: [field('model', 'model', 'Model', 'The free OpenRouter model id to use.')],
		assistant: {
			role: 'You cannot browse OpenRouter’s live list yourself; tell the user which free model to pick, or leave it for them.',
			chips: [],
		},
	},
	raw_model: {
		type: 'raw_model',
		title: title('raw_model'),
		group: groupOf('raw_model'),
		purpose: purpose('raw_model'),
		useWhen: 'Use for full manual control of a model call: custom endpoint, model id, system prompt, temperature, thinking.',
		inputs: [port('prompt', 'text', 'The prompt to send.'), port('model', 'model', 'Overrides the model field when wired.')],
		outputs: [port('output', 'text', 'The model’s reply.')],
		fields: [
			field('url', 'url', 'Endpoint', 'OpenAI-compatible chat completions URL.'),
			field('model', 'model', 'Model', 'The model id to call.'),
			field('system', 'longtext', 'System prompt', 'Sent before the user prompt.'),
			field('temperature', 'text', 'Temperature', 'Empty uses the model’s default.'),
			field('thinking', 'enum', 'Thinking', 'Reasoning effort.', ['', 'none', 'low', 'medium', 'high']),
			field('maxTokens', 'text', 'Max tokens', 'Output token limit; empty uses the model’s default.'),
			field('keyRef', 'text', 'Key', 'API key for the endpoint. Secret — never set or shown by AI.', undefined, undefined, false),
		],
		assistant: {
			role: 'You set the endpoint, model and call settings; never write a real API key.',
			chips: ['Use a local Ollama endpoint', 'Set system prompt to…', 'High reasoning effort'],
		},
	},
	video: {
		type: 'video',
		title: title('video'),
		group: groupOf('video'),
		purpose: purpose('video'),
		useWhen: 'Use to play a video or YouTube link on the card.',
		inputs: [port('url', 'text', 'Overrides the url field when wired.')],
		outputs: [port('output', 'text', 'Passes the URL through.')],
		fields: [field('url', 'url', 'URL', 'Video or YouTube link.'), field('autoplay', 'boolean', 'Autoplay', 'Start playing automatically.')],
		assistant: {
			role: 'You set the video URL.',
			chips: ['Play this video'],
		},
	},
	file_in: {
		type: 'file_in',
		title: title('file_in'),
		group: groupOf('file_in'),
		purpose: purpose('file_in'),
		useWhen: 'Use to bring a file (uploaded) or a URL into the pipeline as text, an image, a spreadsheet-as-CSV, or a hash.',
		inputs: [port('url', 'text', 'Overrides the url field when the source is URL.')],
		outputs: [port('output', 'any', 'The file’s content (text, image, CSV, or hash), depending on action.')],
		fields: [
			field('source', 'enum', 'Source', 'Upload a file, or read a URL.', ['upload', 'url']),
			field('url', 'url', 'URL', 'The file/page to read (source = url).'),
			field('action', 'enum', 'Output', 'Output the content as text, or its SHA-256 hash.', ['text', 'sha256']),
			field('asText', 'boolean', 'As text', 'Read a spreadsheet as CSV text instead of leaving it as a binary file.'),
		],
		assistant: {
			role: 'You set the source and output mode. You cannot upload a file yourself; put "the user needs to upload a file here" in notes when a file is needed and none is attached.',
			chips: ['Read from a URL', 'Output the file’s hash'],
		},
	},
	url_in: {
		type: 'url_in',
		title: title('url_in'),
		group: groupOf('url_in'),
		purpose: purpose('url_in'),
		useWhen: 'Replaced by "Read from"; never add this type, only old canvases may still have one.',
		inputs: [],
		outputs: [port('output', 'text', 'The URL, or fetched page text.')],
		fields: [field('url', 'url', 'URL', 'The address.'), field('fetchBody', 'boolean', 'Fetch page text', 'Fetch the page and output its readable text instead of the address.')],
		assistant: {
			role: 'This node type is replaced by "Read from"; suggest that instead of changing this one, unless it is already on the canvas.',
			chips: [],
		},
		hidden: true,
	},
	sleep: {
		type: 'sleep',
		title: title('sleep'),
		group: groupOf('sleep'),
		purpose: purpose('sleep'),
		useWhen: 'Use to pause the pipeline for a fixed time before passing its input on.',
		inputs: [port('input', 'any', 'Passed through after the delay.')],
		outputs: [port('output', 'any', 'The same value, delayed.')],
		fields: [field('ms', 'number', 'Milliseconds', 'How long to wait.')],
		assistant: {
			role: 'You set the delay in milliseconds.',
			chips: ['Wait 1 second', 'Wait 500ms'],
		},
	},
	web_search: {
		type: 'web_search',
		title: title('web_search'),
		group: groupOf('web_search'),
		purpose: purpose('web_search'),
		useWhen: 'Use to search the live web (Exa, Tavily, or Brave) and get back a ranked list of pages.',
		inputs: [port('query', 'text', 'Overrides the query field when wired.')],
		outputs: [
			port('output', 'text', 'Markdown numbered list: "1. [title](url) — snippet".'),
			port('results', 'text', 'The raw results as a JSON array.'),
			port('urls', 'text', 'Just the URLs, one per line.'),
			port('answer', 'text', "Tavily's short generated answer, when requested and returned; empty otherwise."),
		],
		fields: [
			field('provider', 'enum', 'Provider', 'Which search API to call.', ['exa', 'tavily', 'brave'], 'exa'),
			field('query', 'longtext', 'Query', 'The search query. Supports {{vars}}.'),
			field('count', 'number', 'Results', 'How many results to ask for (1–20).', undefined, 5),
			field('tavilyDepth', 'enum', 'Depth', 'Tavily only: search depth.', ['basic', 'advanced'], 'basic'),
			field('tavilyIncludeAnswer', 'boolean', 'Include answer', 'Tavily only: also ask for a short generated answer.'),
			field('exaIncludeText', 'boolean', 'Include page text', "Exa only: fetch each result's extracted page text."),
			field('keyRef', 'text', 'Key', 'API key for the chosen provider. Secret — never set or shown by AI.', undefined, undefined, false),
		],
		assistant: {
			role: 'You choose the provider, write the search query, and set how many results to ask for.',
			chips: ['Search the web for…', 'Find recent news about…', 'Use Tavily and include an answer'],
			rules: ['Never write a real API key; leave the key field for the user to fill in.'],
		},
	},
	agent: {
		type: 'agent',
		title: title('agent'),
		group: groupOf('agent'),
		purpose: purpose('agent'),
		useWhen: 'Use for a task that needs several steps: searching the web, calling MCP tools, reading a skill, then answering.',
		inputs: [
			port('context', 'any', 'Optional extra context (e.g. an upstream node\'s output).'),
			port('task', 'text', 'Overrides the task field when wired.'),
			port('model', 'model', 'Overrides the model field when wired.'),
		],
		outputs: [
			port('output', 'text', 'The agent\'s final answer.'),
			port('steps', 'text', 'The step transcript (tool calls and results) as JSON.'),
		],
		fields: [
			field('model', 'model', 'Model', 'The agent model to run (needs the "agent" capability).'),
			field('task', 'longtext', 'Task', 'What the agent should do. Supports {{vars}}.'),
			field('search', 'json', 'Search', 'Search provider ids the agent may call (e.g. ["exa"]).', undefined, '[]'),
			field('mcpServers', 'json', 'MCP servers', 'MCP server ids whose tools the agent may call.', undefined, '[]'),
			field('skills', 'json', 'Skills', 'Skill ids the agent may read and use.', undefined, '[]'),
			field('systemPrompt', 'longtext', 'System prompt', 'Extra instructions added to the agent\'s system prompt.'),
			field('maxSteps', 'number', 'Max steps', 'Stop after this many turns (1-40).', undefined, 12),
			field('answerFormat', 'enum', 'Answer format', 'Adds a format instruction and validates the answer, re-asking once if it does not parse; empty/old cards = plain text.', ['text', 'table', 'json'], 'text'),
		],
		assistant: {
			role: 'You write the task, pick a model with the agent capability, and choose which search providers, MCP servers and skills it may use.',
			chips: ['Research X and summarize it', 'Look up the current price of…', 'Use the configured MCP server to…'],
			rules: [
				'Only choose search/MCP/skill ids that are actually configured; leave the lists empty otherwise.',
				'Each `{{name}}` written in Task gets its own `var:<name>` input port (same convention as Web search/Generate text) — wire a value into it instead of editing Task at run time.',
			],
		},
	},
	table_view: {
		type: 'table_view',
		title: title('table_view'),
		group: groupOf('table_view'),
		purpose: purpose('table_view'),
		useWhen: 'Use as a final step to look at a table: sort a column, filter rows, see the row count, and copy it as CSV. Usually the last card in a DataPipe/Database/Chart chain.',
		inputs: [tablePort('data', 'The table to show.')],
		outputs: [
			tablePort('output', 'The currently visible rows (after the filter box and any column sort) as CSV.'),
			port('json', 'text', 'The same visible rows as a JSON array of objects.'),
		],
		fields: [
			field('text', 'longtext', 'Table text', 'Literal input table, used when the data port is not wired. Any table-text form works (CSV/TSV/semicolon/JSON/Markdown); auto-detected.'),
		],
		assistant: {
			role: 'This node has nothing to configure beyond the input table; suggest it whenever the user wants to look at, sort, or filter a table, or copy it out as CSV.',
			chips: ['Show this table', 'Let me sort and filter this'],
		},
	},
	html_preview: {
		type: 'html_preview',
		title: title('html_preview'),
		group: groupOf('html_preview'),
		purpose: purpose('html_preview'),
		useWhen: 'Use to render HTML/CSS/JS you (or an LLM) produced — a full page, a fragment, or LLM output with fenced ```html/```css/```js blocks — in a sandboxed preview, and pass the assembled document on.',
		inputs: [
			port('text', 'text', 'Full HTML document, fragment, or LLM output with fenced ```html/```css/```js blocks.'),
			port('html', 'text', 'Overrides the html fenced block (or the Text field) when wired.'),
			port('css', 'text', 'Overrides the css fenced block when wired.'),
			port('js', 'text', 'Overrides the js fenced block when wired.'),
		],
		outputs: [port('output', 'text', 'The assembled HTML document (with its CSP meta tag).')],
		fields: [
			field('text', 'longtext', 'Text', 'Full HTML document, fragment, or LLM output with fenced ```html/```css/```js blocks.'),
			field('html', 'code', 'HTML', 'Overrides the html fenced block (or the Text field).'),
			field('css', 'code', 'CSS', 'Overrides the css fenced block.'),
			field('js', 'code', 'JS', 'Overrides the js fenced block.'),
			field('allowNetwork', 'boolean', 'Allow network', 'Relaxes the CSP so the preview can load images/styles/scripts/fetches over https.', undefined, false, false),
			field('heightPx', 'number', 'Preview height', 'The in-card preview height in pixels.', undefined, 220, false),
		],
		assistant: {
			role: 'You set the HTML/CSS/JS to preview (usually the Text field, from an upstream LLM or prompt). Never turn on "Allow network" unless the user asks.',
			chips: ['Preview this HTML', 'Show the HTML this model wrote'],
			rules: ['Leave "Allow network" off unless the user explicitly asks for network access.'],
		},
	},
	html_form: {
		type: 'html_form',
		title: title('html_form'),
		group: groupOf('html_form'),
		purpose: purpose('html_form'),
		useWhen: 'Use for option cards, buttons, or a form that need a user click or submit before the pipeline continues — e.g. an LLM writes "3 option cards as HTML", this card shows them and waits, then outputs the chosen value for the next card (an If or a Decision switch).',
		inputs: [
			port('text', 'text', 'Buttons/options or a <form> — a fragment, a full page, or LLM output with fenced ```html/```css/```js blocks.'),
			port('html', 'text', 'Overrides the html fenced block (or the Text field) when wired.'),
			port('css', 'text', 'Overrides the css fenced block when wired.'),
			port('js', 'text', 'Overrides the js fenced block when wired.'),
		],
		outputs: [
			port('output', 'text', 'The assembled HTML document (with its CSP meta tag and the bridge script).'),
			port('json', 'text', "The user's submission as pretty JSON: a form submit's fields, or a clicked button's { clicked, value, ...data-* }."),
			port('value', 'text', "A single routable value: the clicked button's data-value, or the one field of a one-field form — wire this (not json) into a Decision switch."),
		],
		fields: [
			field('text', 'longtext', 'Text', 'Buttons/options or a <form> — a fragment, a full page, or LLM output with fenced ```html/```css/```js blocks.'),
			field('html', 'code', 'HTML', 'Overrides the html fenced block (or the Text field).'),
			field('css', 'code', 'CSS', 'Overrides the css fenced block.'),
			field('js', 'code', 'JS', 'Overrides the js fenced block.'),
			field('allowNetwork', 'boolean', 'Allow network', 'Relaxes the CSP so the form can load images/styles/scripts/fetches over https.', undefined, false, false),
			field('heightPx', 'number', 'Preview height', 'The in-card preview height in pixels.', undefined, 220, false),
		],
		assistant: {
			role: 'You write the option cards/buttons/form as HTML (usually the Text field). The card waits for the user to click or submit, then outputs the JSON for whatever reads it next. Never turn on "Allow network" unless the user asks.',
			chips: ['Make 3 option cards as HTML', 'Turn this into clickable choices', 'Build a short form'],
			rules: [
				'Leave "Allow network" off unless the user explicitly asks for network access.',
				'A clickable option needs a `data-value` (or `value`) attribute — that becomes the single `value` a downstream card can test.',
				'`output` is the assembled HTML page — never wire it into anything expecting the user\'s answer. For one value (route a choice), wire `value` into a Decision switch\'s `decision` input. For several form fields, wire `json` into a JSON fields card instead.',
			],
		},
	},
	json_fields: {
		type: 'json_fields',
		title: title('json_fields'),
		group: groupOf('json_fields'),
		purpose: purpose('json_fields'),
		useWhen: 'Use to pull several named fields out of one JSON value (an object, or JSON inside a ```json fence) in one card, instead of a separate Text tools "JSON value" per field.',
		inputs: [port('json', 'text', 'The JSON to read (also JSON inside a ```json fence); overrides the Json field when wired.')],
		outputs: [port('rest', 'text', 'The input object minus the top-level key of every extracted path, as JSON — whatever was not pulled out.')],
		fields: [
			field('json', 'longtext', 'Json', 'Literal input, used when the json port is not wired.'),
			field('paths', 'longtext', 'Paths', 'One path per line (value, topic, data[0].name, customer.country…); each becomes its own output port, labeled with the path. A path that resolves to nothing is an empty output plus a warning, not an error.'),
		],
		assistant: {
			role: 'You write one path per line in `paths`, matching the field names the user wants out of the JSON.',
			chips: ['Pull out name and email', 'Get the first item\'s title', 'Read customer.country'],
			rules: ['Each output port is `path:<slug-of-the-path>`, not a fixed name — wire by the path text, e.g. "customer.country".'],
		},
	},
	extract: {
		type: 'extract',
		title: title('extract'),
		group: groupOf('extract'),
		purpose: purpose('extract'),
		useWhen: 'Use to pull the one real table/JSON/code/list out of an LLM or Agent answer that mixes it with chatty prose, instead of a Text tools detour.',
		inputs: [port('text', 'text', 'The prose to search; overrides the Text field when wired.')],
		outputs: [
			tablePort('table', 'The found Markdown table (or csv fence, in auto mode), as CSV. Empty unless a table was found.'),
			port('json', 'text', 'The found JSON object/array (fenced or bare). Empty unless JSON was found.'),
			port('code', 'text', 'The found fenced block\'s own contents (find: "fence"). Empty otherwise.'),
			port('list', 'text', 'The found bullet/numbered list, one item per line. Empty unless a list was found.'),
		],
		fields: [
			field('text', 'longtext', 'Text', 'Literal input, used when the text port is not wired.'),
			field('find', 'enum', 'Find', 'What to look for; auto finds whichever of a table/csv-or-json fence/bare JSON/bullet list appears first.', ['auto', 'table', 'json', 'fence', 'list']),
			field('lang', 'text', 'Language', 'find: fence only — restrict to one fenced language (blank = any).'),
			field('clean', 'boolean', 'Clean numbers', 'Strip **bold** markers, a trailing % off numbers, and thousands separators.'),
		],
		assistant: {
			role: 'You pick what to find (usually auto) and whether to clean numbers, based on what the upstream LLM/Agent answer looks like.',
			chips: ['Pull the table out of this answer', 'Get the JSON this model returned', 'Turn the bullet list into items'],
		},
	},
	// WP50: AI cards (group "AI models"). Kept short: the whole catalog shares one prompt budget.
	doc_qa: {
		type: 'doc_qa',
		title: title('doc_qa'),
		group: groupOf('doc_qa'),
		purpose: purpose('doc_qa'),
		useWhen: 'Use to answer questions from long text: notes, manuals, pages, text files. Retrieves the best chunks (embeddings, or BM25 keywords without an embed model).',
		inputs: [
			port('documents', 'text', 'Text, a table of texts, or file paths / URLs (one per line).'),
			port('question', 'text', 'The question.'),
			port('model', 'model', 'Overrides the model.'),
		],
		outputs: [
			port('answer', 'text', 'Answer citing [1], [2]…; says when the documents lack it.'),
			tablePort('sources', 'rank, score, chunk, document.'),
		],
		fields: [
			field('documents', 'longtext', 'Documents', 'Used when unwired.'),
			field('question', 'longtext', 'Question', 'Used when unwired.'),
			field('chunkSize', 'number', 'Chunk size', 'Chars per chunk.', undefined, 800),
			field('overlap', 'number', 'Overlap', 'Chars shared by chunks.', undefined, 100),
			field('topK', 'number', 'Top K', 'Chunks given to the model.', undefined, 5),
			field('model', 'model', 'Model', 'Chat model; empty = default.'),
			field('embedModel', 'model', 'Search', '"" auto, "bm25" keywords, or an embed model.', undefined, '', false),
		],
		assistant: {
			role: 'You set the question, chunk size and Top K.',
			chips: ['Answer questions about this document', 'Use smaller chunks'],
		},
	},
	classify: {
		type: 'classify',
		title: title('classify'),
		group: groupOf('classify'),
		purpose: purpose('classify'),
		useWhen: 'Use when the answer must be one of a fixed list of labels (sentiment, topic, spam), for a text or every table row.',
		inputs: [port('input', 'text', 'Text, or a table (row by row).'), port('model', 'model', 'Overrides the model.')],
		outputs: [
			port('label', 'text', 'The label(s); one line per row for a table.'),
			tablePort('table', 'Input plus label and confidence (0-1) columns.'),
		],
		fields: [
			field('input', 'longtext', 'Input', 'Used when unwired.'),
			field('labels', 'longtext', 'Labels', 'One per line, optional "label: description".'),
			field('multiLabel', 'boolean', 'Multi-label', 'Allow several labels.', undefined, false),
			field('column', 'text', 'Column', 'Table column to classify; blank = auto.'),
			field('model', 'model', 'Model', 'Chat model; empty = default.'),
		],
		assistant: {
			role: 'You write the labels, with a short description when one is not obvious.',
			chips: ['Sentiment: positive, neutral, negative', 'Tag each row by topic'],
		},
	},
	speech_to_text: {
		type: 'speech_to_text',
		title: title('speech_to_text'),
		group: groupOf('speech_to_text'),
		purpose: purpose('speech_to_text'),
		useWhen: 'Use to turn audio (a file, URL or microphone recording) into text.',
		inputs: [port('audio', 'any', 'File path, URL or data URL.'), port('model', 'model', 'Overrides the model.')],
		outputs: [port('text', 'text', 'The transcript.'), tablePort('segments', 'start, end, text; empty without timestamps.')],
		fields: [
			field('audio', 'text', 'Audio', 'Recording or path, used when unwired.'),
			field('language', 'text', 'Language', 'Blank = auto, or a code like en.'),
			field('model', 'model', 'Model', 'Speech-to-text model; empty = default.'),
		],
		assistant: { role: 'You set the language only when the user names one.', chips: ['Transcribe this recording'] },
	},
	text_to_speech: {
		type: 'text_to_speech',
		title: title('text_to_speech'),
		group: groupOf('text_to_speech'),
		purpose: purpose('text_to_speech'),
		useWhen: 'Use to read text aloud into an audio file.',
		inputs: [port('text', 'text', 'The text to speak.'), port('model', 'model', 'Overrides the model.')],
		outputs: [port('output', 'text', 'Audio file path (/api/files/…).')],
		fields: [
			field('text', 'longtext', 'Text', 'Used when unwired.'),
			field('voice', 'text', 'Voice', 'e.g. alloy, nova; blank = default.'),
			field('format', 'enum', 'Format', 'Audio file type.', ['mp3', 'wav'], 'mp3'),
			field('model', 'model', 'Model', 'Text-to-speech model; empty = default.'),
		],
		assistant: { role: 'You pick a voice and format.', chips: ['Read this aloud', 'Make a wav file'] },
	},
	template: {
		type: 'template',
		title: title('template'),
		group: groupOf('template'),
		purpose: purpose('template'),
		useWhen: 'Use to build one piece of text (a JSON body, an HTML report, a message) from several wired values at once, instead of chaining Text tools "Template" calls.',
		inputs: [],
		outputs: [port('output', 'text', 'The filled template.')],
		fields: [
			field('template', 'longtext', 'Template', 'The text to fill: {{name}} for a plain value, {{name|table}} to render a table value as a table. Each distinct name becomes its own input port.'),
			field('escape', 'enum', 'Escape', 'How each plain {{name}} value is encoded before insertion (never applied to a {{name|table}} rendering).', ['none', 'json', 'html', 'url', 'csv']),
		],
		assistant: {
			role: 'You write the template text, using {{name}} for each value the user wants inserted (and {{name|table}} for a table), and pick the escape mode the destination needs (e.g. json for a webhook body).',
			chips: ['Build a JSON body for a webhook', 'Write an HTML report with this table', 'Combine these into one message'],
			rules: ['Each input port is `var:<name>`, named after the `{{name}}` it fills — the same convention Generate text/Web search use.'],
		},
	},
	merge: {
		type: 'merge',
		title: title('merge'),
		group: groupOf('merge'),
		purpose: purpose('merge'),
		useWhen: 'Use after an If or Decision switch to recombine its branches into one value downstream — e.g. one Save or Output after several possible prompts, one per choice.',
		// in1/in2 always exist; in3.. appear once wired (DYNAMIC_PORTS) — never a fixed count.
		inputs: [
			port('in1', 'any', 'Branch 1.'),
			port('in2', 'any', 'Branch 2.'),
		],
		outputs: [port('output', 'any', 'Whichever branch(es) delivered, combined per Mode.')],
		fields: [
			field(
				'mode',
				'enum',
				'Mode',
				'"first" runs as soon as any wired branch has a value. "all"/"json" wait for every wired branch to settle (delivered or not taken) before joining whichever did.',
				['first', 'all', 'json']
			),
			field('separator', 'text', 'Join with', 'Inserted between branches in "all" mode.', undefined, '\\n'),
		],
		assistant: {
			role: 'Wire each possible branch (an If\'s then/else, or a Decision switch\'s outputs) into its own in1, in2, … port, and pick the mode: "first" for an either/or choice, "all"/"json" to collect every branch that ran.',
			chips: ['Combine the branches of this switch', 'One output no matter which branch ran'],
			rules: ['More `inN` ports appear automatically as you wire them — never ask the user to set a count.'],
		},
	},
	gallery: {
		type: 'gallery',
		title: title('gallery'),
		group: groupOf('gallery'),
		purpose: purpose('gallery'),
		useWhen: 'Use as a final step to see more than one image at once — Generate image\'s own "All images" output, a For each loop over image URLs, or any table with a url/image/src column.',
		inputs: [port('images', 'text', 'Newline-joined URLs, a JSON list, or a table with a url/image/src column.')],
		outputs: [port('output', 'text', 'The same list, passed through.')],
		fields: [field('columns', 'number', 'Columns', 'How many images per row in the grid (1-8).', undefined, 3)],
		assistant: {
			role: 'This node has nothing to configure beyond the input list; suggest it whenever the user wants to see several images at once, or download them all.',
			chips: ['Show these images as a grid', 'Let me download all of these'],
		},
	},
	// Flow safety (WP49)
	try_catch: {
		type: 'try_catch',
		title: title('try_catch'),
		group: groupOf('try_catch'),
		purpose: purpose('try_catch'),
		useWhen: 'Use around cards that may fail (HTTP, AI, Code) to take another path on failure instead of stopping, optionally retrying first.',
		inputs: [port('input', 'any', 'Fed into the body.'), port('result', 'any', 'Wire the end of the body back here.')],
		outputs: [
			port('body', 'text', 'Feeds the body (the cards that may fail).'),
			port('output', 'text', 'The body result when it succeeded (else STOP).'),
			port('error', 'text', 'The error message when a body card failed after all retries (else STOP).'),
		],
		fields: [
			field('retries', 'number', 'Retries', 'Extra attempts after a failure (0-5).', undefined, 0),
			field('waitSec', 'number', 'Wait between retries', 'Seconds to wait before each retry.', undefined, 1),
		],
		assistant: {
			role: 'You set how a failing body is retried.',
			chips: ['Retry 3 times', 'Wait 5 s between retries'],
			rules: ['Wire body → (cards) → result, like a For each body. Exactly one of output / error delivers.'],
		},
	},
	ask_user: {
		type: 'ask_user',
		title: title('ask_user'),
		group: groupOf('ask_user'),
		purpose: purpose('ask_user'),
		useWhen: 'Use to pause a flow for a person: approve a draft, pick an option, or type an answer.',
		inputs: [port('input', 'any', 'Shown via {{input}} in Question; approve/reject pass it on.')],
		outputs: [
			port('answer', 'text', 'The choice or text; for approve, the input. STOP when rejected.'),
			port('rejected', 'text', 'The input when the user rejected, else STOP.'),
		],
		fields: [
			field('question', 'longtext', 'Question', 'The question; {{input}} is replaced with the input.'),
			field('answerType', 'enum', 'Answer type', 'How the user answers.', ['approve', 'choose', 'text'], 'approve'),
			field('options', 'longtext', 'Options', 'For "choose": one option per line.'),
			field('timeoutMin', 'number', 'Timeout (min)', 'Give up (error) after this many minutes; 0 waits forever.', undefined, 0),
		],
		assistant: {
			role: 'You write the question and its answer choices.',
			chips: ['Approve before sending', 'Pick one of three options'],
		},
	},
	set_variable: {
		type: 'set_variable',
		title: title('set_variable'),
		group: groupOf('set_variable'),
		purpose: purpose('set_variable'),
		useWhen: 'Use to keep a value under a name for the whole canvas, to read it elsewhere with get_variable without a wire.',
		inputs: [port('value', 'any', 'The value to store.')],
		outputs: [port('output', 'text', 'The value, passed on.')],
		fields: [field('name', 'text', 'Name', 'The variable name (case-sensitive).', undefined, 'myVar')],
		assistant: { role: 'You name the variable.', chips: ['Store as "summary"'] },
	},
	get_variable: {
		type: 'get_variable',
		title: title('get_variable'),
		group: groupOf('get_variable'),
		purpose: purpose('get_variable'),
		useWhen: 'Use to read a canvas variable made by set_variable. In one run it waits for every set_variable of that name.',
		inputs: [port('after', 'any', 'Optional: wire anything to run after it (its value is ignored).')],
		outputs: [port('output', 'text', 'The variable value.')],
		fields: [field('name', 'text', 'Name', 'The variable name to read.', undefined, 'myVar')],
		assistant: { role: 'You pick which variable to read.', chips: ['Read "summary"'] },
	},
	notify: {
		type: 'notify',
		title: title('notify'),
		group: groupOf('notify'),
		purpose: purpose('notify'),
		useWhen: 'Use at the end of a long flow to tell the user it finished (desktop notification + in-app notice).',
		inputs: [port('input', 'any', 'Passed through; {{input}} in Title/Message.')],
		outputs: [port('output', 'any', 'The input, unchanged.')],
		fields: [
			field('title', 'text', 'Title', 'Notification title.', undefined, 'Flow finished'),
			field('message', 'longtext', 'Message', 'Notification text; {{input}} allowed.', undefined, '{{input}}'),
			field('sound', 'boolean', 'Sound', 'Play a sound.', undefined, true),
		],
		assistant: { role: 'You write the notification text.', chips: ['Tell me when done'] },
	},
}

/** Whether every NODE_PORTS type has a spec (used by the coverage test). */
export function hasSpecForEveryPort(): boolean {
	return Object.keys(NODE_PORTS).every((type) => !!NODE_SPECS[type])
}

// ---------------------------------------------------------------------------
// WP38 (GAPS-08/R): dynamic ports — ids that depend on the node's own content (an option
// list, a paths field, a column set, a port count), so they cannot be literal entries in
// NODE_SPECS.inputs/outputs the way `decision`/`output`/… are. `shared/aiPlan.ts` uses this
// list to accept a plan wire into/out of one of these instead of rejecting it as "not a port
// of this node"; `tests/e2e/ai-catalog-ports.spec.ts` uses it to check the real node
// definitions (`getPorts()`) agree with what's declared here, for both the default state and a
// representative variant of each dynamic family.
// ---------------------------------------------------------------------------
export interface DynamicPortRule {
	type: string
	direction: 'in' | 'out'
	/** A real port id on this node matches when it starts with this prefix. */
	prefix: string
	dataType: string
	note: string
}

export const DYNAMIC_PORTS: DynamicPortRule[] = [
	// {{name}} template variables (shared/templateVars.ts): one `var:<name>` input port per
	// distinct {{name}} found in the node's own template-ish field(s) — only on the types that
	// actually fill a template; wiring var:* into any other type is rejected.
	{ type: 'agent', direction: 'in', prefix: 'var:', dataType: 'any', note: 'One per {{name}} in Task.' },
	{ type: 'chat', direction: 'in', prefix: 'var:', dataType: 'any', note: 'One per {{name}} in Message or System prompt.' },
	{ type: 'generate_text', direction: 'in', prefix: 'var:', dataType: 'any', note: 'One per {{name}} in Prompt or System prompt.' },
	{ type: 'image_gen', direction: 'in', prefix: 'var:', dataType: 'any', note: 'One per {{name}} in Prompt.' },
	{ type: 'raw_model', direction: 'in', prefix: 'var:', dataType: 'any', note: 'One per {{name}} in System prompt.' },
	{ type: 'template', direction: 'in', prefix: 'var:', dataType: 'any', note: 'One per {{name}} in Template.' },
	{ type: 'text_ai', direction: 'in', prefix: 'var:', dataType: 'any', note: 'One per {{name}} in Prompt override, Extra instruction, or System prompt.' },
	{ type: 'web_search', direction: 'in', prefix: 'var:', dataType: 'any', note: 'One per {{name}} in Query.' },
	// Decision switch: choice mode outputs one `opt:<slug>` per line of Options (plus the fixed
	// "other"); score mode outputs one `band:<slug>` per line of Bands. Slug: lower-case,
	// non-alphanumerics to "_" (shared/decisionRoute.ts's slugOption).
	{ type: 'decision_switch', direction: 'out', prefix: 'opt:', dataType: 'any', note: 'Choice mode: one per line of Options.' },
	{ type: 'decision_switch', direction: 'out', prefix: 'band:', dataType: 'any', note: 'Score mode: one per line of Bands.' },
	// JSON fields: one `path:<slug>` output per line of Paths (shared/jsonFields.ts's slugPath).
	{ type: 'json_fields', direction: 'out', prefix: 'path:', dataType: 'text', note: 'One per line of Paths.' },
	// For each (Split: table rows): one `row:<column>` output per column of the table.
	{ type: 'for_each', direction: 'out', prefix: 'row:', dataType: 'text', note: 'Split: table rows — one per column of the table.' },
	// Code: in1..in20 / output, out2..out20, sized by Input count / Output count (default:
	// in1, in2, output). `codeInputId`/`codeOutputId` in shared/codePorts.ts.
	{ type: 'code', direction: 'in', prefix: 'in', dataType: 'any', note: 'in1..in20, sized by Input count.' },
	{ type: 'code', direction: 'out', prefix: 'out', dataType: 'any', note: 'output, out2..out20, sized by Output count.' },
	// Merge: in1, in2 always exist; in3..in20 appear automatically once wired — one spare port
	// past the highest one connected, with no count field (shared/.../MergeNode.tsx's
	// mergeInputCount). Wire a 3rd+ branch directly into in3/in4/…
	{ type: 'merge', direction: 'in', prefix: 'in', dataType: 'any', note: 'in3..in20 appear once wired (in1/in2 always exist).' },
]

/** The dynamic-port rule a real or planned port id matches for this node type, if any. */
export function findDynamicPort(type: string, portId: string, direction: 'in' | 'out'): DynamicPortRule | undefined {
	return DYNAMIC_PORTS.find((rule) => rule.type === type && rule.direction === direction && portId.startsWith(rule.prefix))
}

function clamp(text: string, max = 400): string {
	return text.length > max ? text.slice(0, max - 1) + '…' : text
}

function fieldLine(f: FieldSpec): string {
	const options = f.options?.length ? ` {${clamp(f.options.join(', '), 160)}}` : ''
	return `    - ${f.key} (${f.kind}): ${f.description}${options}`
}

function portLine(p: PortSpec): string {
	return `${p.id}:${p.dataType}`
}

/** One node's full spec as compact text, for a prompt. */
export function nodeSpecText(type: string): string {
	const spec = NODE_SPECS[type]
	if (!spec) return ''
	const lines = [
		`### ${type} — ${spec.title}`,
		spec.purpose,
		`Use when: ${spec.useWhen}`,
		`Inputs: ${spec.inputs.length ? spec.inputs.map(portLine).join(', ') : 'none'}`,
		`Outputs: ${spec.outputs.length ? spec.outputs.map(portLine).join(', ') : 'none'}`,
		'Fields:',
		...(spec.fields.length ? spec.fields.map(fieldLine) : ['    none']),
	]
	const dynamic = DYNAMIC_PORTS.filter((rule) => rule.type === type)
	if (dynamic.length) {
		lines.push('Dynamic ports (not in the lists above; valid anyway, named by content):')
		for (const rule of dynamic) lines.push(`    - ${rule.direction} \`${rule.prefix}*\` (${rule.dataType}): ${rule.note}`)
	}
	if (type === 'table') {
		lines.push('Operations (op) and their own parameters:')
		for (const op of TABLE_OPS) {
			if (op.hidden) continue
			const params = op.params.map((p) => p.field + (p.options ? `=[${p.options.map((o) => o.value).join('|')}]` : '')).join(', ')
			lines.push(`    - ${op.id}: ${op.description}${params ? ` (${params})` : ''}`)
		}
	}
	return lines.join('\n')
}

/**
 * Compact text covering the given types (default: all), for the "Build with AI"
 * and node-specialist prompts. Kept under the budget by trimming field option lists.
 */
export function specPrompt(types?: string[]): string {
	const list = (types && types.length ? types : Object.keys(NODE_SPECS)).filter((type) => NODE_SPECS[type])
	return list.map(nodeSpecText).join('\n\n')
}

/** WP48: one short line per card type the AI may add, for the agent's prompt (brief, not the full spec). */
export function cardCatalogText(types?: string[]): string {
	const list = (types && types.length ? types : Object.keys(NODE_SPECS)).filter((type) => NODE_SPECS[type] && !NODE_SPECS[type].hidden)
	return list.map((type) => `- ${type} — ${NODE_SPECS[type].title}: ${clamp(NODE_SPECS[type].purpose, 110)}`).join('\n')
}

/**
 * WP48: a card's choice fields with ALL their options (the spec text clamps long option lists),
 * so the card specialist picks an existing option instead of inventing code or a regex.
 */
export function fieldOptionsText(type: string): string {
	const spec = NODE_SPECS[type]
	if (!spec) return ''
	const lines = spec.fields
		.filter((f) => f.options?.length)
		.map((f) => `- ${f.key}: ${f.options!.map((o) => JSON.stringify(o)).join(', ')}`)
	return lines.length
		? `Choice fields and every allowed value (use one of these exact values; prefer an existing option over writing code, a formula or a regex):\n${lines.join('\n')}`
		: ''
}

export { opSpec }
