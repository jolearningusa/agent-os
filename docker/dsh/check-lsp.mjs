// Build-time check: does a stdio language server really start?
// Spec: docs/dsh_specs/dsh-coding-workspace.md (CW1, "Dev image").
//
//   node check-lsp.mjs <command> [args...]
//
// Sends one LSP `initialize` request and exits 0 once the server answers it
// with its capabilities. Anything else (missing command, early exit, no answer
// in time) exits 1. For servers such as pyright-langserver that have no
// --version or --help to probe.
import { spawn } from 'node:child_process'

const [command, ...args] = process.argv.slice(2)
// Generous: the staging server is slow while it builds several images at once.
const timeoutMs = Number(process.env.CHECK_LSP_TIMEOUT_MS ?? 180_000)

function finish(error) {
  if (error) console.error(`check-lsp: ${command ? `${command}: ` : ''}${error}`)
  child?.kill('SIGKILL')
  process.exit(error ? 1 : 0)
}

let child
if (!command) finish('usage: check-lsp.mjs <command> [args...]')
child = spawn(command, args, { stdio: ['pipe', 'pipe', 'inherit'] })
child.on('error', (error) => finish(error.message))
child.on('close', (code, signal) => finish(`exited before answering (${signal ?? code})`))
child.stdin.on('error', () => {}) // The close handler reports an early exit.
setTimeout(() => finish(`no answer in ${timeoutMs} ms`), timeoutMs)

let buffer = Buffer.alloc(0)
child.stdout.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk])
  for (;;) {
    const headerEnd = buffer.indexOf('\r\n\r\n')
    if (headerEnd < 0) return
    const length = /content-length: *(\d+)/i.exec(buffer.toString('latin1', 0, headerEnd))
    if (!length) return finish('not an LSP message on stdout')
    const end = headerEnd + 4 + Number(length[1])
    if (buffer.length < end) return
    let message
    try {
      message = JSON.parse(buffer.toString('utf8', headerEnd + 4, end))
    } catch {
      return finish('invalid JSON on stdout')
    }
    buffer = buffer.subarray(end)
    // Servers may send log notifications before the response.
    if (message.id === 1 && !message.method) {
      return finish(message.result?.capabilities ? undefined : 'initialize failed')
    }
  }
})

const body = JSON.stringify({
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { processId: null, rootUri: null, capabilities: {} },
})
child.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
