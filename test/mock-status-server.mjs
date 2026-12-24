#!/usr/bin/env node
/**
 * Tiny loopback mock of the staged bridge's read-only /v1/status endpoint.
 * Used ONLY by test/install-selftest.ps1 to exercise install/upgrade version probes in isolation.
 * It never touches a live profile, live bridge data, or the network beyond 127.0.0.1.
 *
 * Usage: node test/mock-status-server.mjs --data-dir <dir> --control-protocol <n> [--bridge-version <v>]
 * Writes <data-dir>/endpoint.json after listening and reads <data-dir>/token for Bearer auth.
 */

import { createServer } from 'node:http'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

function parseArgs(argv) {
  const flags = {}
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith('--')) {
      const key = argv[i].slice(2)
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith('--')) { flags[key] = next; i += 1 } else { flags[key] = true }
    }
  }
  return flags
}

const flags = parseArgs(process.argv.slice(2))
const dataDir = typeof flags['data-dir'] === 'string' ? flags['data-dir'] : ''
if (dataDir === '') {
  console.error('mock-status-server: --data-dir required')
  process.exit(2)
}
const controlProtocol = Number(flags['control-protocol'] ?? 1)
const bridgeVersion = typeof flags['bridge-version'] === 'string' ? flags['bridge-version'] : '0.3.0-mock-status'
const token = readFileSync(join(dataDir, 'token'), 'utf8').trim()
if (token === '') {
  console.error('mock-status-server: empty token')
  process.exit(2)
}

const server = createServer((req, res) => {
  const chunks = []
  req.on('data', (chunk) => chunks.push(chunk))
  req.on('end', () => {
    const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization : ''
    if (req.method !== 'POST' || req.url !== '/v1/status') {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'mock status server only serves POST /v1/status' } }))
      return
    }
    if (auth !== `Bearer ${token}`) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: { code: 'UNAUTHORIZED', message: 'bad mock token' } }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      ok: true,
      value: {
        bridge: 'dsh-dot-bridge',
        bridgeVersion,
        protocol: 1,
        controlProtocol,
        controlEnabled: controlProtocol >= 1,
        requestCount: 0,
        createRequestCount: 0,
        controlRequestCount: 0,
        dataDir: '(mock status; intentionally not real)',
      },
    }))
  })
})

server.listen(0, '127.0.0.1', () => {
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  writeFileSync(join(dataDir, 'endpoint.json'), `${JSON.stringify({
    schema: 1,
    bridge: 'dsh-dot-bridge',
    host: '127.0.0.1',
    port,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    mock: true,
  }, null, 2)}\n`, 'utf8')
})

function shutdown() {
  try { server.close() } catch { /* ignore */ }
  process.exit(0)
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
