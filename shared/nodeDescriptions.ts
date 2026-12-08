/**
 * One-line descriptions and search keywords for every node type, used by the
 * on-canvas node picker (wire-drop search) and reused by node-specific AI help.
 * Covers every type in `NODE_PORTS` (shared/nodeCatalog.ts), including hidden
 * types, so the coverage test can check every key once.
 */

export interface NodeDescription {
	title: string
	description: string
	keywords: string[]
}

export const NODE_DESCRIPTIONS: Record<string, NodeDescription> = {
	prompt: {
		title: 'Prompt',
		description: 'A block of text you type, used as a prompt or any fixed string.',
		keywords: ['text', 'input', 'string', 'write'],
	},
	prompt_concat: {
		title: 'Concat',
		description: 'Joins a prefix, a main value and a suffix into one piece of text.',
		keywords: ['join', 'combine', 'merge', 'text', 'template'],
	},
	text_tool: {
		title: 'Text tools',
		description: 'Splits, joins, replaces, or otherwise transforms one or two text values.',
		keywords: ['text', 'string', 'split', 'replace', 'join', 'transform'],
	},
	http: {
		title: 'HTTP request',
		description: 'Sends a GET/POST/PUT/PATCH/DELETE request and returns the response.',
		keywords: ['web', 'api', 'request', 'fetch', 'rest', 'url'],
	},
	download: {
		title: 'Download URL',
		description: 'Downloads a URL to a file on this machine.',
		keywords: ['web', 'file', 'save', 'url', 'fetch'],
	},
	net_tool: {
		title: 'Network tools',
		description: 'Runs a network check (ping, traceroute, dig, whois, ports, subnet) on a target.',
		keywords: ['network', 'ping', 'dns', 'whois', 'ports', 'diagnostic'],
	},
	postgres: {
		title: 'Postgres',
		description: 'Runs SQL against Postgres, or imports a CSV into a new table.',
		keywords: ['sql', 'database', 'postgres', 'query', 'import', 'csv'],
	},
	text_ai: {
		// UI-09: paired with generate_text below, which looked almost identical in the
		// library/search picker (same icon, same "Input"-first layout). Lead with what makes
		// this one different — it picks a ready-made job and runs it on text you already have —
		// instead of a generic "AI text" that reads the same as "Generate text" at a glance.
		title: 'Edit text (AI)',
		description: 'Pick a ready-made job — summarize, translate, rewrite, classify — and run it on text you already have.',
		keywords: ['ai', 'llm', 'rewrite', 'translate', 'edit', 'instruction', 'transform', 'existing'],
	},
	generate_text: {
		title: 'Generate text',
		description: 'Write new text from a prompt you type, optionally looking at an image too.',
		keywords: ['ai', 'llm', 'generate', 'caption', 'describe', 'vision', 'write', 'new', 'compose'],
	},
	chat: {
		title: 'Chat message',
		description: 'One turn of a branching chat conversation with an LLM.',
		keywords: ['ai', 'chat', 'conversation', 'message', 'llm'],
	},
	jev: {
		title: 'JEV decision',
		description: 'Asks a judge model a yes/no, multiple-choice, or scored question and returns probabilities.',
		keywords: ['ai', 'decision', 'classifier', 'judge', 'probability', 'choice'],
	},
	decision_switch: {
		title: 'Decision switch',
		description: 'Routes a value to one output based on a JEV (or other) decision: yes/no, one of several options, or a score band.',
		keywords: ['switch', 'route', 'decide', 'branch', 'yes', 'no', 'choice', 'score', 'band', 'jev'],
	},
	load_image: {
		title: 'Load image',
		description: 'Loads an image from a URL, a file path, a paste, or a drag-and-drop.',
		keywords: ['image', 'upload', 'file', 'url', 'load'],
	},
	camera: {
		title: 'Camera',
		description: 'Takes a photo with the webcam.',
		keywords: ['image', 'webcam', 'photo', 'capture'],
	},
	capture: {
		title: 'Capture',
		description: 'A drawable area: capture anything drawn on the canvas as an image.',
		keywords: ['image', 'draw', 'sketch', 'canvas'],
	},
	crop: {
		title: 'Crop',
		description: 'Crops an image to an aspect ratio or a custom box.',
		keywords: ['image', 'crop', 'aspect', 'trim'],
	},
	image_resize: {
		title: 'Resize',
		description: 'Resizes an image to new dimensions.',
		keywords: ['image', 'resize', 'scale', 'dimensions'],
	},
	image_filter: {
		title: 'Filter',
		description: 'Adjusts brightness, contrast and saturation on an image, or applies a preset.',
		keywords: ['image', 'filter', 'brightness', 'contrast', 'saturation', 'preset'],
	},
	image_tool: {
		title: 'Image tools',
		description: 'Combines two images (blend, overlay, difference…) or runs a single-image tool.',
		keywords: ['image', 'blend', 'overlay', 'combine', 'tool'],
	},
	adjust: {
		title: 'Adjust',
		description: 'Quick image adjustment node (legacy; prefer Filter).',
		keywords: ['image', 'adjust', 'filter'],
	},
	image_gen: {
		title: 'Generate image',
		description: 'Generates one or more images from a prompt with an image model (Google, OpenAI, OpenRouter, or a custom URL).',
		keywords: ['image', 'ai', 'generate', 'txt2img', 'dall-e', 'imagen', 'flux', 'stable diffusion'],
	},
	number: {
		title: 'Number',
		description: 'A single number value, adjustable with a slider or the spinner.',
		keywords: ['number', 'value', 'slider', 'constant'],
	},
	random: {
		title: 'Random',
		description: 'Picks a random number, or a random item from a list.',
		keywords: ['random', 'chance', 'shuffle', 'pick'],
	},
	if: {
		title: 'If / else',
		description: 'Routes a value down one of two outputs based on a condition. For else-if, wire another If to "else".',
		keywords: ['logic', 'branch', 'condition', 'if', 'else', 'elif', 'else if'],
	},
	logic: {
		title: 'And / Or / Not',
		description: 'Combines two boolean inputs with a logic operator.',
		keywords: ['logic', 'boolean', 'and', 'or', 'not'],
	},
	for_each: {
		title: 'For each',
		description: 'Runs the rest of the graph once per item in a list, or once per number in a range.',
		keywords: ['loop', 'iterate', 'list', 'each', 'repeat', 'range', 'count', 'numbers'],
	},
	while: {
		title: 'While',
		description: 'Runs the rest of the graph again and again while a condition on the value holds, up to Max iterations.',
		keywords: ['loop', 'while', 'repeat', 'until', 'iterate', 'again'],
	},
	router: {
		title: 'Router',
		description: 'Copies one input to each of several outputs (legacy).',
		keywords: ['logic', 'route', 'switch', 'branch'],
	},
	code: {
		title: 'Code',
		description: 'Runs a small TypeScript, JavaScript or Python function with your own inputs and outputs. Python works offline; packages such as numpy or pandas download on first use.',
		keywords: ['code', 'script', 'function', 'typescript', 'python', 'javascript'],
	},
	subgraph: {
		title: 'Packed group',
		description: 'A packed-up group of nodes shown as one box; double-click to open it.',
		keywords: ['group', 'pack', 'collapse', 'subgraph'],
	},
	output: {
		title: 'Output',
		description: 'Shows whatever reaches it (text, image, Markdown, Mermaid, JSON, or a link).',
		keywords: ['preview', 'view', 'result', 'display'],
	},
	save: {
		title: 'Save to file',
		description: 'Saves text or an image to a file on this machine.',
		keywords: ['save', 'export', 'file', 'write'],
	},
	table: {
		title: 'DataPipe',
		description: 'One table operation at a time: filter, sort, add a column, join, and more. Chain several to build a pipeline.',
		keywords: ['table', 'csv', 'tsv', 'xlsx', 'data', 'spreadsheet', 'pipe'],
	},
	chart: {
		title: 'Chart',
		description: 'Draws a bar, line, area, scatter, pie, histogram or heatmap chart from a table.',
		keywords: ['chart', 'graph', 'plot', 'visualization', 'bar', 'line', 'area', 'scatter', 'pie', 'donut', 'histogram', 'heatmap'],
	},
	chart_line: {
		title: 'Line chart',
		description: 'Draws a line chart from a table: one series per y column over the x column, aggregated or raw.',
		keywords: ['line', 'chart', 'trend', 'time series', 'plot'],
	},
	chart_bar: {
		title: 'Bar chart',
		description: 'Draws a bar chart from a table: one bar per x category, one series per y column, aggregated.',
		keywords: ['bar', 'column', 'chart', 'compare', 'plot'],
	},
	chart_pie: {
		title: 'Pie chart',
		description: 'Draws a pie chart from a table: one slice per x category, values aggregated from the first y column.',
		keywords: ['pie', 'share', 'proportion', 'chart', 'donut'],
	},
	profile: {
		title: 'Profile',
		description: 'Shows what is in a table: column types, fill rate, distinct values, min/max and a histogram.',
		keywords: ['profile', 'stats', 'statistics', 'summary', 'types', 'histogram', 'quality', 'data quality'],
	},
	database: {
		title: 'Database',
		description: 'Opens a SQLite/.db file and runs a query against it. Click a table to query it.',
		keywords: ['sqlite', 'database', 'sql', 'table', 'query'],
	},
	openrouter: {
		title: 'OpenRouter free',
		description: 'Picks a free model on OpenRouter to use as the model id.',
		keywords: ['ai', 'model', 'openrouter', 'free'],
	},
	raw_model: {
		title: 'Raw model',
		description: 'A model call with every setting on the card: endpoint, model id, key, system prompt.',
		keywords: ['ai', 'model', 'api', 'endpoint', 'raw', 'advanced'],
	},
	model_source: {
		title: 'Model provider',
		description: 'Fetches the models a custom OpenAI-compatible URL serves and outputs the one you pick.',
		keywords: ['ai', 'model', 'provider', 'openai-compatible', 'ollama', 'openrouter', 'fetch models'],
	},
	video: {
		title: 'Video link',
		description: 'Plays a video or YouTube link on the card and passes the link on.',
		keywords: ['video', 'youtube', 'player', 'media'],
	},
	file_in: {
		title: 'Read from',
		description: 'Reads an uploaded file or a URL: text, an image, a spreadsheet (as CSV), or SHA-256 of the bytes.',
		keywords: ['file', 'url', 'upload', 'read', 'hash', 'csv', 'xlsx', 'image'],
	},
	url_in: {
		title: 'URL in',
		description: 'Reads a URL, optionally fetching the page text. Replaced by "Read from"; kept so old canvases still load.',
		keywords: ['url', 'web', 'fetch', 'read'],
	},
	sleep: {
		title: 'Sleep',
		description: 'Waits a number of milliseconds before passing its input on.',
		keywords: ['delay', 'wait', 'pause', 'timer'],
	},
	web_search: {
		title: 'Web search',
		description: 'Searches the web with Exa, Tavily, or Brave and returns a list of results.',
		keywords: ['web', 'search', 'exa', 'tavily', 'brave', 'google', 'results', 'find'],
	},
	agent: {
		title: 'Agent',
		description: 'Runs a task with an LLM agent that can search the web, call MCP tools, and read skills.',
		keywords: ['agent', 'mcp', 'tool', 'search', 'skill', 'autonomous', 'task'],
	},
	table_view: {
		title: 'Table view',
		description: 'Shows a table as a sortable, filterable grid, with a row count and Copy as CSV.',
		keywords: ['table', 'view', 'grid', 'sort', 'filter', 'csv', 'rows', 'spreadsheet'],
	},
	html_preview: {
		title: 'HTML preview',
		description: 'Renders HTML/CSS/JS (a full page, a fragment, or LLM output with fenced code blocks) in a sandboxed preview.',
		keywords: ['html', 'preview', 'css', 'js', 'javascript', 'sandbox', 'iframe', 'render', 'webpage'],
	},
	html_form: {
		title: 'HTML form',
		description: 'Same sandboxed preview as HTML preview, but waits for a form submit or a button click and outputs it as JSON.',
		keywords: ['html', 'form', 'button', 'click', 'submit', 'options', 'cards', 'choice', 'sandbox', 'iframe'],
	},
	json_fields: {
		title: 'JSON fields',
		description: 'Pulls one or more named paths out of a JSON value, each as its own output, plus the rest.',
		keywords: ['json', 'fields', 'path', 'extract', 'pick', 'object', 'unpack'],
	},
	extract: {
		title: 'Extract from text',
		description: 'Finds the first table, JSON, fenced code block, or bullet list inside LLM/Agent prose.',
		keywords: ['extract', 'parse', 'table', 'json', 'markdown', 'fence', 'code block', 'bullet', 'list', 'llm', 'agent'],
	},
	doc_qa: {
		title: 'Document Q&A',
		description: 'Answers a question from your documents, citing the passages it used.',
		keywords: ['document', 'documents', 'qa', 'q&a', 'question', 'answer', 'rag', 'retrieval', 'search', 'embeddings', 'bm25', 'pdf', 'notes', 'cite', 'sources', 'ai'],
	},
	classify: {
		title: 'Classify',
		description: 'Sorts text, or each table row, into your labels with a confidence.',
		keywords: ['classify', 'classification', 'label', 'labels', 'category', 'categorize', 'tag', 'sentiment', 'sort', 'triage', 'ai'],
	},
	speech_to_text: {
		title: 'Speech to text',
		description: 'Transcribes audio (a file, URL or recording) to text.',
		keywords: ['speech', 'audio', 'transcribe', 'transcription', 'whisper', 'stt', 'voice', 'microphone', 'record', 'dictate', 'subtitles', 'ai'],
	},
	text_to_speech: {
		title: 'Text to speech',
		description: 'Reads text aloud with an AI voice into an mp3 or wav file.',
		keywords: ['speech', 'tts', 'voice', 'audio', 'read aloud', 'speak', 'narrate', 'mp3', 'wav', 'ai'],
	},
	template: {
		title: 'Template',
		description: 'Fills {{name}} placeholders from wired values into one piece of text, with JSON/HTML/URL/CSV escaping.',
		keywords: ['template', 'fill', 'placeholder', 'vars', 'variables', 'merge', 'json', 'html', 'escape'],
	},
	merge: {
		title: 'Merge',
		description: 'Waits on several branches (e.g. from an If or Decision switch) and combines whichever delivered: first to arrive, all joined, or all as JSON.',
		keywords: ['merge', 'join', 'combine', 'branch', 'wait', 'first', 'union', 'collect'],
	},
	gallery: {
		title: 'Gallery',
		description: 'Shows a list of images as a grid (lines, a JSON list, or a table\'s url column), with "Download all" as a zip.',
		keywords: ['gallery', 'grid', 'images', 'thumbnails', 'zip', 'download', 'batch'],
	},
	// Flow safety (WP49)
	try_catch: {
		title: 'Try / catch',
		description: 'Runs a body of cards; on failure sends the error message down "error" instead of stopping, after optional retries.',
		keywords: ['try', 'catch', 'error', 'retry', 'fail', 'fallback', 'exception', 'safe'],
	},
	ask_user: {
		title: 'Ask user',
		description: 'Pauses the run and asks you: approve or reject, choose an option, or type an answer.',
		keywords: ['ask', 'approve', 'reject', 'human', 'confirm', 'question', 'pause', 'review', 'choose'],
	},
	set_variable: {
		title: 'Set variable',
		description: 'Stores a value under a name for the whole canvas (saved with it).',
		keywords: ['variable', 'set', 'store', 'global', 'name', 'state', 'save'],
	},
	get_variable: {
		title: 'Get variable',
		description: 'Reads a canvas variable; waits for every Set variable of that name in the same run.',
		keywords: ['variable', 'get', 'read', 'global', 'name', 'state'],
	},
	notify: {
		title: 'Notify',
		description: 'Shows a desktop notification and an in-app notice, then passes its input on.',
		keywords: ['notify', 'notification', 'alert', 'toast', 'done', 'sound', 'desktop', 'message'],
	},
}
