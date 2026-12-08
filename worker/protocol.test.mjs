// M0 hello: the worker's stdin/stdout JSON protocol, driven as a real subprocess
// (the same way the node server will drive it in M1). Run with `node worker/protocol.test.mjs`.
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const CSV = 'data/hello-pipeline.csv'

function start() {
	const proc = spawn(path.join(root, '.venv', 'bin', 'python3'), [path.join(root, 'worker', 'worker.py')], {
		cwd: root,
		stdio: ['pipe', 'pipe', 'pipe'],
	})
	proc.stderr.on('data', (chunk) => process.stderr.write(chunk))
	return proc
}

function request(proc, payload) {
	return new Promise((resolve, reject) => {
		const onData = (chunk) => {
			for (const line of chunk.toString().split('\n')) {
				if (!line.trim()) continue
				proc.stdout.off('data', onData)
				resolve(JSON.parse(line))
			}
		}
		proc.stdout.on('data', onData)
		proc.stdin.write(JSON.stringify(payload) + '\n', (err) => err && reject(err))
	})
}

const proc = start()

// 1. hello: pandas reads the sample csv and reports its columns.
const hello = await request(proc, {
	cmd: 'run',
	code: '__df.assign(total=__df["qty"] * __df["price"])',
	data: CSV,
})
console.log('hello ok =', hello.ok)
console.log('columns =', JSON.stringify(hello.columns))
console.log('rows[0] =', JSON.stringify(hello.rows[0]))
if (!hello.ok || !hello.columns.join(',').includes('total')) {
	console.error('hello run failed the expectations')
	proc.kill()
	process.exit(1)
}

// 2. a failing code body comes back as a structured error, and the worker keeps running.
const fail = await request(proc, { cmd: 'run', code: '__df["nope"]', data: CSV })
console.log('fail ok =', fail.ok, '| error =', fail.error)
if (fail.ok !== false || !fail.error) {
	console.error('expected a structured failure')
	proc.kill()
	process.exit(1)
}

// 3. the worker answers again after the failure (the protocol survives errors).
// M1 shape: a scalar result reports `kind: "value"`.
const again = await request(proc, { cmd: 'run', code: '__df.shape[0]', data: CSV })
console.log('again ok =', again.ok, '| kind =', again.kind, '| value =', JSON.stringify(again.value))
if (!again.ok || again.kind !== 'value' || again.value !== 3) {
	console.error('worker did not survive a failing run')
	proc.kill()
	process.exit(1)
}

// 4. M1: the CSV text itself (not a path) is the normal input form.
const csvText = await request(proc, {
	cmd: 'run',
	code: '__df.assign(total=__df["qty"] * __df["price"])',
	csv: 'product,qty,price\nmug,3,8.5\nlamp,1,42.0\n',
})
if (!csvText.ok || csvText.kind !== 'table' || csvText.rows[0].total !== 25.5) {
	console.error('csv-content run failed the expectations')
	proc.kill()
	process.exit(1)
}
console.log('csv-content ok =', csvText.ok, '| rows[0].total =', csvText.rows[0].total)

proc.stdin.write(JSON.stringify({ cmd: 'stop' }) + '\n')
await new Promise((resolve) => proc.on('exit', resolve))
console.log('worker protocol: all three exchanges passed')
