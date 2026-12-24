#!/usr/bin/env node
/**
 * Offline validator for the optional Dot relay adapter planning config. NO network I/O, NO relay client,
 * NO deployment. Rejects anything that looks like an active/real configuration in this stage.
 */
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const DEFAULT_CONFIG = resolve(HERE, '..', 'adapters', 'dot-mcp-relay.example.json')
const EVENT_STATUSES = new Set(['completed', 'aborted', 'failed', 'interrupted', 'ended'])
const ENV_NAME = /^[A-Z][A-Z0-9_]{2,64}$/

function error(code, message, details) { return { code, message, ...(details !== undefined ? { details } : {}) } }

function validate(config) {
  const errors = []
  if (config === null || typeof config !== 'object' || Array.isArray(config)) return [error('BAD_SHAPE', 'config must be a JSON object')]
  if (config.schema !== 1) errors.push(error('BAD_SCHEMA', 'schema must be 1'))
  if (config.enabled !== false) errors.push(error('NOT_DEPLOYED', 'this stage only accepts enabled:false; no relay forwarder is implemented/deployed and no outbound traffic is allowed'))
  if (config.status !== 'planning-placeholder-not-implemented-not-deployed') errors.push(error('BAD_STATUS', 'status must be planning-placeholder-not-implemented-not-deployed'))
  if (config.mode !== 'outbox-forwarder') errors.push(error('BAD_MODE', 'mode must be outbox-forwarder (future opt-in design)'))
  if (typeof config.relayBaseUrl !== 'string' || !/^https:\/\/[a-z0-9.-]+\.invalid(?::\d+)?\/[A-Za-z0-9._~/-]*$/.test(config.relayBaseUrl)) {
    errors.push(error('PLACEHOLDER_URL_REQUIRED', 'relayBaseUrl must be an https://*.invalid/ placeholder path; real relay URLs must not be committed'))
  }
  for (const key of ['adminTokenEnv', 'webhookSecretEnv']) {
    if (typeof config[key] !== 'string' || !ENV_NAME.test(config[key])) errors.push(error('ENV_NAME_INVALID', `${key} must be an environment-variable NAME (not a token value)`))
  }
  if (config.source !== 'dsh-dot-bridge') errors.push(error('BAD_SOURCE', 'source must be dsh-dot-bridge'))
  if (config.eventType !== 'dsh.task.completion') errors.push(error('BAD_EVENT_TYPE', 'eventType must be dsh.task.completion'))
  if (config.idempotencyKeyField !== 'eventId') errors.push(error('BAD_IDEMPOTENCY', 'idempotencyKeyField must be eventId'))
  if (!Array.isArray(config.events) || config.events.length === 0 || config.events.some((event) => !EVENT_STATUSES.has(event))) errors.push(error('BAD_EVENTS', 'events must be a non-empty subset of the five completion statuses'))
  if (config.ackLocalEvent !== 'after-relay-2xx') errors.push(error('BAD_ACK_POLICY', 'ackLocalEvent must be after-relay-2xx'))
  if (!Number.isInteger(config.timeoutMs) || config.timeoutMs < 1000 || config.timeoutMs > 60000) errors.push(error('BAD_TIMEOUT', 'timeoutMs must be an integer 1000..60000'))
  if (config.retry === null || typeof config.retry !== 'object') errors.push(error('BAD_RETRY', 'retry object is required'))
  else {
    if (!Number.isInteger(config.retry.maxAttempts) || config.retry.maxAttempts < 1 || config.retry.maxAttempts > 10) errors.push(error('BAD_RETRY', 'retry.maxAttempts must be 1..10'))
    if (!Array.isArray(config.retry.retryOn) || config.retry.retryOn.some((code) => ![408, 429, 500, 502, 503, 504].includes(code))) errors.push(error('BAD_RETRY', 'retry.retryOn must be HTTP 408/429/500/502/503/504 subset'))
  }
  if (config.tlsVerify !== true) errors.push(error('TLS_VERIFY_REQUIRED', 'tlsVerify must be true'))
  if (config.noRedirects !== true) errors.push(error('NO_REDIRECTS_REQUIRED', 'noRedirects must be true'))
  if (config.allowLocalTest !== false) errors.push(error('LOCAL_TEST_FORBIDDEN', 'allowLocalTest must be false in committed config; local-test mode is an explicit isolated deployment decision, never production'))
  // Reject secret-looking fields/values (e.g. someone pasted a real token or secret into the planning config).
  const raw = JSON.stringify(config)
  const forbiddenFields = ['adminToken', 'webhookSecret', 'apiKey', 'secret', 'password', 'token', 'mcpRelayUrl', 'dotWorkspaceId', 'callbackUrl']
  for (const field of forbiddenFields) {
    if (Object.prototype.hasOwnProperty.call(config, field)) errors.push(error('SECRET_OR_REAL_FIELD_FORBIDDEN', `field ${field} is not allowed in the release placeholder; use env names only`))
  }
  if (/\b[0-9a-f]{32,}\b/i.test(raw) || /\bsk-[A-Za-z0-9_-]{8,}\b/.test(raw)) errors.push(error('SECRET_LIKE_VALUE', 'config contains a token/secret-like value; remove it'))
  return errors
}

try {
  const args = process.argv.slice(2)
  if (args.includes('--help')) {
    console.log('Usage: node scripts/relay-config-check.mjs [--config <file>]')
    console.log('Offline validation only. No network, no relay client, no deployment. Accepts only enabled:false placeholder config.')
    process.exit(0)
  }
  let configPath = DEFAULT_CONFIG
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--config') {
      configPath = resolve(args[++i] ?? '')
    } else {
      throw new Error(`unknown argument: ${args[i]}`)
    }
  }
  let parsed
  try { parsed = JSON.parse(readFileSync(configPath, 'utf8')) } catch (error) { throw new Error(`cannot read/parse config: ${error?.message ?? error}`) }
  const errors = validate(parsed)
  const ok = errors.length === 0
  console.log(JSON.stringify({
    ok,
    validator: 'relay-config-check', networkUsed: false, relayClientImplemented: false, deployed: false,
    configPath, enabled: parsed?.enabled ?? null, errors,
    note: 'Validated a planning placeholder only. No outbound relay traffic, no deployment, no Dot wake.',
  }, null, 2))
  process.exitCode = ok ? 0 : 1
} catch (error) {
  console.log(JSON.stringify({ ok: false, validator: 'relay-config-check', networkUsed: false, error: { code: 'BAD_USAGE', message: error?.message ?? String(error) } }, null, 2))
  process.exitCode = 1
}
