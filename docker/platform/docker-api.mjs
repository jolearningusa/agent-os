// Minimal Docker Engine API client over the Unix socket. No dependencies.
// Used by userd (docker/platform/userd.mjs), the only holder of the socket.
import http from 'node:http'

export class DockerError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

/**
 * @param {string} socketPath - e.g. /var/run/docker.sock
 * @param {string} version - API version prefix; v1.44 is Docker Engine 25+.
 */
export function dockerClient(socketPath, version = 'v1.44') {
  const call = (method, path, body, { timeoutMs = 60000 } = {}) => new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
    const req = http.request({
      socketPath,
      method,
      path: `/${version}${path}`,
      headers: payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {},
      timeout: timeoutMs,
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json
        try { json = text ? JSON.parse(text) : undefined } catch { json = undefined }
        if (res.statusCode >= 400) {
          reject(new DockerError(res.statusCode, json?.message ?? `docker ${method} ${path} -> ${res.statusCode}`))
        } else {
          resolve(json)
        }
      })
    })
    req.on('timeout', () => req.destroy(new Error(`docker ${method} ${path} timed out`)))
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })

  const q = (obj) => new URLSearchParams(obj).toString()

  return {
    call,
    ping: () => call('GET', '/_ping'),
    inspectContainer: async (name) => {
      try { return await call('GET', `/containers/${encodeURIComponent(name)}/json`) } catch (err) {
        if (err.status === 404) return undefined
        throw err
      }
    },
    listContainers: (labels) => call('GET', `/containers/json?${q({ all: 'true', filters: JSON.stringify({ label: labels }) })}`),
    createContainer: (name, config) => call('POST', `/containers/create?${q({ name })}`, config),
    startContainer: (name) => call('POST', `/containers/${encodeURIComponent(name)}/start`),
    stopContainer: (name, seconds = 30) => call('POST', `/containers/${encodeURIComponent(name)}/stop?t=${seconds}`, undefined, { timeoutMs: (seconds + 30) * 1000 }),
    removeContainer: (name) => call('DELETE', `/containers/${encodeURIComponent(name)}?force=true`),
    inspectImage: async (ref) => {
      try { return await call('GET', `/images/${encodeURIComponent(ref)}/json`, undefined, { timeoutMs: 5000 }) } catch (err) {
        if (err.status === 404) return undefined
        throw err
      }
    },
    inspectNetwork: async (name) => {
      try { return await call('GET', `/networks/${encodeURIComponent(name)}`) } catch (err) {
        if (err.status === 404) return undefined
        throw err
      }
    },
    createNetwork: (name, labels) => call('POST', '/networks/create', { Name: name, Driver: 'bridge', CheckDuplicate: true, Labels: labels }),
    removeNetwork: (name) => call('DELETE', `/networks/${encodeURIComponent(name)}`),
    connectNetwork: (network, container, aliases = []) => call('POST', `/networks/${encodeURIComponent(network)}/connect`, {
      Container: container,
      EndpointConfig: { Aliases: aliases },
    }),
    disconnectNetwork: (network, container) => call('POST', `/networks/${encodeURIComponent(network)}/disconnect`, { Container: container, Force: true }),
  }
}
