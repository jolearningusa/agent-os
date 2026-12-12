// Container healthcheck: GET / on the address the entrypoint bound.
// Without the login token DSH answers 401, which still means it is up;
// only no answer or a 5xx counts as unhealthy.
import { readFileSync } from 'node:fs'

const host = readFileSync('/tmp/dsh-bind-host', 'utf8').trim()
const port = process.env.DSH_PORT ?? '3080'
try {
  const res = await fetch(`http://${host}:${port}/`, { signal: AbortSignal.timeout(3000) })
  process.exit(res.status < 500 ? 0 : 1)
} catch {
  process.exit(1)
}
