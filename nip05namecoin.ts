/* global WebSocket */

/**
 * NIP-05 resolution for Namecoin `.bit` identifiers.
 *
 * Mirrors the shape of `./nip05.ts` so call sites can chain the two:
 *
 *   import * as namecoin from 'nostr-tools/nip05namecoin'
 *   import * as nip05 from 'nostr-tools/nip05'
 *
 *   const profile = namecoin.isValidIdentifier(input)
 *     ? await namecoin.queryProfile(input)
 *     : await nip05.queryProfile(input)
 *
 * Accepted identifier shapes:
 *
 *   - `alice@example.bit`
 *   - `example.bit`          (uses the `_` root entry)
 *   - `www.example.bit`      (selects `map.www` on `d/example`)
 *   - `d/example`            (domain namespace)
 *   - `id/alice`             (identity namespace)
 *   - a `nostr:` NIP-21 URI prefix is tolerated
 *
 * Resolution walks the Namecoin blockchain via a public ElectrumX
 * server (WebSocket-over-TLS transport): finds the most recent
 * `name_update` transaction for `d/<domain>` or `id/<name>`, parses
 * its value JSON, and extracts the `nostr` field (either the simple
 * `"hex-pubkey"` form or the object `{names: {...}, relays: {...}}`
 * form used by Amethyst and the `.bit` NIP-05 spec draft).
 *
 * Ported from the Go reference at
 * https://github.com/mstrofnone/nostrlib-nip05-namecoin (itself a
 * port of the Kotlin implementation in Amethyst and the Swift port
 * in Nostur).
 *
 * # Transport notes
 *
 * This module speaks JSON-RPC over WSS to an ElectrumX server. By
 * default it uses the global `WebSocket` (native in browsers and
 * Node 22+). In Node you can plug in a different implementation via
 * `useWebSocketImplementation` — for example, the `ws` package
 * combined with a custom `tls` agent that pins the server's
 * self-signed certificate.
 *
 * The shipped {@link DEFAULT_ELECTRUMX_SERVERS} list includes two
 * CA-validated endpoints that work in browsers and one self-signed
 * operator (also available by IP) that requires a pinned WebSocket
 * implementation. The Node companion handles both policies.
 */

import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'

import {
  isValidNamecoinApex,
  isValidNamecoinMapLabel,
  isValidNamecoinReference,
  resolveNamecoinRecord,
  type JsonObject,
} from './nip05namecoin-import.ts'
import { ProfilePointer } from './nip19.ts'

/** A pluggable WebSocket implementation. Must match the browser API. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type WebSocketCtor = any

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _WebSocket: WebSocketCtor
try {
  _WebSocket = WebSocket
} catch (_) {
  null
}

/**
 * Inject a WebSocket implementation. Useful in Node < 22, or when you
 * need to pin self-signed certs (pass `ws` constructed with a custom
 * `tls.Agent`, or a wrapper around it).
 */
export function useWebSocketImplementation(impl: WebSocketCtor): void {
  _WebSocket = impl
}

/** A single Namecoin ElectrumX endpoint. */
export type ElectrumXServer = {
  /** Hostname, e.g. `electrumx.testls.space`. */
  host: string
  /** Port, e.g. `50004` for the WSS endpoint. */
  port: number
  /** WSS path. Defaults to `/`. */
  path?: string
}

/**
 * Default list of Namecoin ElectrumX WSS endpoints, tried in order.
 *
 * The `testls.space` endpoints use publicly trusted certificates.
 * `nmc2.bitcoins.sk` uses a self-signed certificate, so browsers will
 * refuse it; the Node companion trusts its certificate by pin.
 */
export const DEFAULT_ELECTRUMX_SERVERS: ElectrumXServer[] = [
  { host: 'electrumx.testls.space', port: 50004 },
  // nginx terminates this CA-validated WSS endpoint on port 50014.
  { host: 'electrumx2.testls.space', port: 50014 },
  { host: 'nmc2.bitcoins.sk', port: 57004 },
  { host: '46.229.238.187', port: 57004 },
]

/** Blocks until a Namecoin name expires (~250 days). */
const NAME_EXPIRE_DEPTH = 36000

/** Whole-lookup budget, including fallback servers and imported names. */
export const NAMECOIN_LOOKUP_TIMEOUT_MS = 40_000

/** Delay before racing the next ElectrumX server when its predecessor stalls. */
export const NAMECOIN_HEDGE_DELAY_MS = 1_500

const HEX_PUBKEY_RE = /^[0-9a-fA-F]{64}$/

/**
 * Returns `true` when `identifier` should be routed to Namecoin
 * resolution instead of DNS-based NIP-05. Match targets:
 *
 * - `<anything>.bit`
 * - `alice@<anything>.bit`
 * - `d/<name>`
 * - `id/<name>`
 *
 * The match is intentionally cheap: callers use it as a front-door
 * check in hot paths.
 */
export function isValidIdentifier(identifier?: string | null): boolean {
  if (!identifier) return false
  let s = identifier.trim().toLowerCase()
  if (s.startsWith('nostr:')) s = s.slice(6)
  if (s.startsWith('d/') || s.startsWith('id/')) return true
  return s.endsWith('.bit')
}

/** Alias for {@link isValidIdentifier}. */
export const isDotBit = isValidIdentifier

type ParsedIdentifier = {
  /** The underlying Namecoin name, e.g. `d/example` or `id/alice`. */
  namecoinName: string
  /** The local-part within the name value, e.g. `alice` or `_`. */
  localPart: string
  /** True for `d/` names (domain + `names` map), false for `id/` names. */
  isDomain: boolean
  /** Optional DNS-ordered path through the record's `map` tree. */
  subdomainSelector: string
}

const LOCAL_PART_RE = /^[a-z0-9._-]+$/

function parseIdentifier(raw: string): ParsedIdentifier | null {
  let input = raw.trim()
  if (input.length >= 6 && input.slice(0, 6).toLowerCase() === 'nostr:') {
    input = input.slice(6)
  }
  const lower = input.toLowerCase()

  if (lower.startsWith('d/')) {
    if (!isValidNamecoinReference(lower)) return null
    return { namecoinName: lower, localPart: '_', isDomain: true, subdomainSelector: '' }
  }
  if (lower.startsWith('id/')) {
    if (
      lower.length < 4 ||
      lower.length > 255 ||
      !Array.from(lower).every(char => {
        const code = char.charCodeAt(0)
        return code >= 33 && code <= 126
      })
    ) {
      return null
    }
    return { namecoinName: lower, localPart: '_', isDomain: false, subdomainSelector: '' }
  }

  const at = input.indexOf('@')
  if (at >= 0) {
    if (at !== input.lastIndexOf('@')) return null
    const localPart = input.slice(0, at).toLowerCase() || '_'
    if (!LOCAL_PART_RE.test(localPart)) return null
    const host = parseBitHostname(input.slice(at + 1))
    return host ? { ...host, localPart } : null
  }

  return parseBitHostname(input)
}

function parseBitHostname(raw: string): ParsedIdentifier | null {
  const input = raw.trim().replace(/\.$/, '')
  if (!input || input.length > 253) return null
  const labels = input.toLowerCase().split('.')
  if (labels.length < 2 || labels[labels.length - 1] !== 'bit') return null

  const apex = labels[labels.length - 2]
  if (!isValidNamecoinApex(apex)) return null
  const subdomains = labels.slice(0, -2)
  if (subdomains.some(label => !isValidNamecoinMapLabel(label))) return null

  return {
    namecoinName: `d/${apex}`,
    localPart: '_',
    isDomain: true,
    subdomainSelector: subdomains.join('.'),
  }
}

/**
 * Resolve a `.bit` / `d/` / `id/` identifier to a Nostr
 * {@link ProfilePointer}.
 *
 * Returns `null` if the identifier shape is invalid, the name is not
 * registered (or expired), the name value lacks a valid `nostr` field,
 * or every configured server failed to respond.
 *
 * Network errors and blockchain-level negatives are treated the same
 * (returning `null`) so that the signature matches
 * {@link queryProfile} from `./nip05.ts`.
 */
export async function queryProfile(
  identifier: string,
  servers: ElectrumXServer[] = DEFAULT_ELECTRUMX_SERVERS,
  timeoutMs: number = NAMECOIN_LOOKUP_TIMEOUT_MS,
): Promise<ProfilePointer | null> {
  const parsed = parseIdentifier(identifier)
  if (!parsed || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return null
  const deadline = Date.now() + timeoutMs

  const valueJSON = await nameShowWithFallback(parsed.namecoinName, servers, deadline)
  if (!valueJSON) return null

  let parsedRoot: JsonObject
  try {
    const value: unknown = JSON.parse(valueJSON)
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
    parsedRoot = value as JsonObject
  } catch {
    return null
  }

  let merged: JsonObject
  try {
    merged = await resolveNamecoinRecord(parsed.namecoinName, parsedRoot, parsed.subdomainSelector, importedName =>
      nameShowWithFallback(importedName, servers, deadline),
    )
  } catch {
    // Failed imports/delegates, cycles, malformed records, and exhausted
    // traversal bounds fail closed rather than resurrecting a local key.
    return null
  }
  if (Date.now() >= deadline) return null

  const extracted = extractNostrFromObject(merged, parsed)
  if (!extracted) return null

  const { pubkey, relays } = extracted
  const pointer: ProfilePointer = { pubkey }
  if (relays && relays.length > 0) pointer.relays = relays
  return pointer
}

/**
 * Like `nip05.isValid` but for `.bit` identifiers. Returns `false` on
 * any lookup failure.
 */
export async function isValid(
  pubkey: string,
  identifier: string,
  servers?: ElectrumXServer[],
  timeoutMs?: number,
): Promise<boolean> {
  const res = await queryProfile(identifier, servers, timeoutMs)
  return res ? res.pubkey.toLowerCase() === pubkey.toLowerCase() : false
}

// ---------------------------------------------------------------------------
// ElectrumX transport (WSS)
// ---------------------------------------------------------------------------

/** Namecoin script opcodes used by the name-index script. */
const OP_NAME_UPDATE = 0x53 // OP_3, repurposed by Namecoin as OP_NAME_UPDATE
const OP_NAME_FIRSTUPDATE = 0x52 // OP_2, repurposed by Namecoin as OP_NAME_FIRSTUPDATE
const OP_2DROP = 0x6d
const OP_DROP = 0x75
const OP_RETURN = 0x6a
const OP_PUSHDATA1 = 0x4c
const OP_PUSHDATA2 = 0x4d
const OP_PUSHDATA4 = 0x4e

const textEncoder = new TextEncoder()

/**
 * Race servers with staggered starts until one returns the raw JSON value.
 * A failed server starts the next one immediately; a stalled server starts
 * it after the hedge delay. A negative answer stops new attempts but gives
 * already-running attempts one hedge interval to produce a slower positive
 * answer. Losing sockets are closed when the race settles.
 */
async function nameShowWithFallback(
  name: string,
  servers: ElectrumXServer[],
  deadline: number,
): Promise<string | null> {
  let nextIndex = 0
  let running = 0
  let negative = false
  let settled = false
  let negativeTimer: ReturnType<typeof setTimeout> | undefined
  const hedgeTimers = new Set<ReturnType<typeof setTimeout>>()
  const controllers = new Set<AbortController>()

  let finish!: (value: string | null) => void
  const answer = new Promise<string | null>(resolve => {
    finish = value => {
      if (settled) return
      settled = true
      if (negativeTimer !== undefined) clearTimeout(negativeTimer)
      for (const timer of hedgeTimers) clearTimeout(timer)
      hedgeTimers.clear()
      for (const controller of controllers) controller.abort()
      controllers.clear()
      resolve(value)
    }
  })

  const settleIfDone = () => {
    if (running > 0 || (!negative && nextIndex < servers.length)) return
    finish(null)
  }

  const startNext = () => {
    if (settled || negative || nextIndex >= servers.length) return
    if (Date.now() >= deadline) {
      finish(null)
      return
    }

    const srv = servers[nextIndex++]
    const controller = new AbortController()
    controllers.add(controller)
    running++

    const hedgeTimer = setTimeout(() => {
      hedgeTimers.delete(hedgeTimer)
      startNext()
    }, NAMECOIN_HEDGE_DELAY_MS)
    hedgeTimers.add(hedgeTimer)

    nameShow(name, srv, deadline, controller.signal).then(
      value => {
        clearTimeout(hedgeTimer)
        hedgeTimers.delete(hedgeTimer)
        if (settled) return
        finish(value)
      },
      error => {
        clearTimeout(hedgeTimer)
        hedgeTimers.delete(hedgeTimer)
        controllers.delete(controller)
        if (settled) return
        running--

        if (error instanceof NameMissError) {
          const firstNegative = !negative
          negative = true
          if (firstNegative && running > 0) {
            negativeTimer = setTimeout(() => finish(null), NAMECOIN_HEDGE_DELAY_MS)
          }
        } else {
          // Transport error or malformed server response: try the next server.
          startNext()
        }
        settleIfDone()
      },
    )
  }

  startNext()
  settleIfDone()
  return answer
}

class NameMissError extends Error {}

/**
 * Open a short-lived WSS connection, run the name_show flow, and
 * return the raw JSON value (the string stored against `name` on
 * chain), or `null` if the name is not registered / has expired.
 *
 * Throws on transport-level failures so the caller can try the next
 * server.
 */
async function nameShow(
  name: string,
  srv: ElectrumXServer,
  deadline: number,
  signal?: AbortSignal,
): Promise<string | null> {
  if (!_WebSocket) {
    throw new Error(
      'nip05namecoin: no WebSocket implementation available. In Node < 22, call useWebSocketImplementation(impl).',
    )
  }

  const url = buildWSSUrl(srv)
  const rpc = new RPC(new _WebSocket(url))
  const abort = () => rpc.close()
  signal?.addEventListener('abort', abort, { once: true })
  try {
    await withDeadline(rpc.opened, deadline, signal)

    // 1. Negotiate protocol version. Response discarded; we only
    //    care the socket is alive.
    await withDeadline(rpc.call('server.version', ['nostr-tools/nip05namecoin', '1.4']), deadline, signal)

    // 2. Ask for the name's transaction history.
    const script = buildNameIndexScript(textEncoder.encode(name))
    const scriptHash = electrumScriptHash(script)
    const history = await withDeadline(
      rpc.call<Array<{ tx_hash: string; height: number }>>('blockchain.scripthash.get_history', [scriptHash]),
      deadline,
      signal,
    )
    if (!history || history.length === 0) throw new NameMissError()
    const latest = history[history.length - 1]

    // 3. Fetch the full (verbose) transaction.
    const tx = await withDeadline(
      rpc.call<{ vout: Array<{ scriptPubKey?: { hex?: string } }> }>('blockchain.transaction.get', [
        latest.tx_hash,
        true,
      ]),
      deadline,
      signal,
    )

    // 4. Get current block height for expiry check. Without a valid height
    // we cannot distinguish a live name from an expired one, so fail closed
    // and let the hedged resolver try another server.
    const header = await withDeadline(
      rpc.call<{ height?: number }>('blockchain.headers.subscribe', []),
      deadline,
      signal,
    )
    if (!header || typeof header.height !== 'number' || !Number.isSafeInteger(header.height) || header.height < 0) {
      throw new Error('ElectrumX returned an invalid block height')
    }
    const currentHeight = header.height

    if (currentHeight > 0 && latest.height > 0 && currentHeight - latest.height >= NAME_EXPIRE_DEPTH) {
      throw new NameMissError()
    }

    const value = extractNameValue(tx.vout, name)
    if (value === null) throw new Error('ElectrumX transaction does not contain the requested name')
    return value
  } finally {
    signal?.removeEventListener('abort', abort)
    rpc.close()
  }
}

class LookupTimeoutError extends Error {}
class LookupCancelledError extends Error {}

async function withDeadline<T>(promise: Promise<T>, deadline: number, signal?: AbortSignal): Promise<T> {
  const remaining = deadline - Date.now()
  if (remaining <= 0) throw new LookupTimeoutError('Namecoin lookup timed out')
  if (signal?.aborted) throw new LookupCancelledError('Namecoin lookup cancelled')
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new LookupTimeoutError('Namecoin lookup timed out')), remaining)
  })
  const cancelled = new Promise<never>((_resolve, reject) => {
    if (!signal) return
    onAbort = () => reject(new LookupCancelledError('Namecoin lookup cancelled'))
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([promise, timeout, cancelled])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (signal && onAbort) signal.removeEventListener('abort', onAbort)
  }
}

function buildWSSUrl(srv: ElectrumXServer): string {
  const path = srv.path ?? '/'
  return `wss://${srv.host}:${srv.port}${path.startsWith('/') ? path : '/' + path}`
}

/** Minimal JSON-RPC-2.0 over WebSocket, one in-flight call at a time. */
type RPCPending = { resolve: (v: unknown) => void; reject: (e: Error) => void }

class RPC {
  opened: Promise<void>
  private ws: WebSocket
  private id = 0
  private pending = new Map<number, RPCPending>()

  constructor(ws: WebSocket) {
    this.ws = ws
    let didOpen = false
    this.opened = new Promise((resolve, reject) => {
      ws.addEventListener('open', () => {
        didOpen = true
        resolve()
      })
      ws.addEventListener('error', () => reject(new Error('websocket error')))
      ws.addEventListener('close', () => {
        if (!didOpen) reject(new Error('websocket closed before opening'))
        // Reject any outstanding calls.
        for (const p of this.pending.values()) p.reject(new Error('websocket closed'))
        this.pending.clear()
      })
    })
    ws.addEventListener('message', ev => this.onMessage(ev))
  }

  async call<T = unknown>(method: string, params: unknown[]): Promise<T> {
    const id = ++this.id
    const msg = JSON.stringify({ jsonrpc: '2.0', id, method, params })
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: v => resolve(v as T), reject })
      try {
        this.ws.send(msg)
      } catch (e) {
        this.pending.delete(id)
        reject(e instanceof Error ? e : new Error(String(e)))
      }
    })
  }

  private onMessage(ev: MessageEvent): void {
    let parsed: { id?: number; result?: unknown; error?: unknown }
    try {
      const data = typeof ev.data === 'string' ? ev.data : new TextDecoder().decode(ev.data as ArrayBuffer)
      parsed = JSON.parse(data)
    } catch {
      return
    }
    if (typeof parsed.id !== 'number') return
    const p = this.pending.get(parsed.id)
    if (!p) return
    this.pending.delete(parsed.id)
    if (parsed.error) {
      p.reject(new Error(typeof parsed.error === 'string' ? parsed.error : JSON.stringify(parsed.error)))
    } else {
      p.resolve(parsed.result)
    }
  }

  close(): void {
    try {
      this.ws.close()
    } catch {
      // ignore
    }
  }
}

// ---------------------------------------------------------------------------
// Namecoin script: build index script, parse NAME_UPDATE vout
// ---------------------------------------------------------------------------

/**
 * Build the canonical script used by the Namecoin ElectrumX fork to
 * index names on-chain:
 *
 *   OP_NAME_UPDATE <push(name)> <push(empty)> OP_2DROP OP_DROP OP_RETURN
 *
 * The SHA-256 of this script (reversed, hex-encoded) is the scripthash
 * queried via `blockchain.scripthash.get_history`.
 */
function buildNameIndexScript(nameBytes: Uint8Array): Uint8Array {
  const parts: number[] = []
  parts.push(OP_NAME_UPDATE)
  pushData(parts, nameBytes)
  pushData(parts, new Uint8Array(0))
  parts.push(OP_2DROP, OP_DROP, OP_RETURN)
  return new Uint8Array(parts)
}

function pushData(out: number[], data: Uint8Array): void {
  const n = data.length
  if (n < OP_PUSHDATA1) {
    out.push(n)
  } else if (n <= 0xff) {
    out.push(OP_PUSHDATA1, n)
  } else {
    out.push(OP_PUSHDATA2, n & 0xff, (n >> 8) & 0xff)
  }
  for (let i = 0; i < n; i++) out.push(data[i])
}

/** SHA-256 of `script`, byte-reversed, hex-encoded. */
function electrumScriptHash(script: Uint8Array): string {
  const digest = sha256(script)
  const reversed = new Uint8Array(digest.length)
  for (let i = 0; i < digest.length; i++) reversed[i] = digest[digest.length - 1 - i]
  return bytesToHex(reversed)
}

/** Walk vouts looking for a NAME_UPDATE that matches `name`. */
function extractNameValue(vouts: Array<{ scriptPubKey?: { hex?: string } }>, name: string): string | null {
  for (const vout of vouts || []) {
    const hex = vout?.scriptPubKey?.hex
    if (!hex || (!hex.startsWith('53') && !hex.startsWith('52'))) continue
    let bytes: Uint8Array
    try {
      bytes = hexToBytes(hex)
    } catch {
      continue
    }
    const parsed = parseNameScript(bytes)
    if (!parsed) continue
    if (parsed.name === name) return parsed.value
  }
  return null
}

/** Parse a NAME_UPDATE or NAME_FIRSTUPDATE output script. */
function parseNameScript(script: Uint8Array): { name: string; value: string } | null {
  if (script.length === 0 || (script[0] !== OP_NAME_UPDATE && script[0] !== OP_NAME_FIRSTUPDATE)) return null
  const op = script[0]
  let pos = 1
  const nameRead = readPushData(script, pos)
  if (!nameRead) return null
  pos = nameRead.next
  // FIRSTUPDATE carries <name> <rand> <value>; UPDATE omits <rand>.
  if (op === OP_NAME_FIRSTUPDATE) {
    const randRead = readPushData(script, pos)
    if (!randRead) return null
    pos = randRead.next
  }
  const valueRead = readPushData(script, pos)
  if (!valueRead) return null
  const decoder = new TextDecoder('utf-8', { fatal: false })
  return {
    name: decoder.decode(nameRead.data),
    value: decoder.decode(valueRead.data),
  }
}

function readPushData(script: Uint8Array, pos: number): { data: Uint8Array; next: number } | null {
  if (pos >= script.length) return null
  const op = script[pos]

  if (op === 0x00) {
    return { data: new Uint8Array(0), next: pos + 1 }
  }
  if (op < OP_PUSHDATA1) {
    const length = op
    const end = pos + 1 + length
    if (end > script.length) return null
    return { data: script.slice(pos + 1, end), next: end }
  }
  if (op === OP_PUSHDATA1) {
    if (pos + 2 > script.length) return null
    const length = script[pos + 1]
    const end = pos + 2 + length
    if (end > script.length) return null
    return { data: script.slice(pos + 2, end), next: end }
  }
  if (op === OP_PUSHDATA2) {
    if (pos + 3 > script.length) return null
    const length = script[pos + 1] | (script[pos + 2] << 8)
    const end = pos + 3 + length
    if (end > script.length) return null
    return { data: script.slice(pos + 3, end), next: end }
  }
  if (op === OP_PUSHDATA4) {
    if (pos + 5 > script.length) return null
    const length = script[pos + 1] | (script[pos + 2] << 8) | (script[pos + 3] << 16) | (script[pos + 4] << 24)
    const end = pos + 5 + length
    if (end < 0 || end > script.length) return null
    return { data: script.slice(pos + 5, end), next: end }
  }
  return null
}

function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0) throw new Error('hex: odd length')
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) {
    const b = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
    if (Number.isNaN(b)) throw new Error('hex: invalid byte')
    out[i] = b
  }
  return out
}

// ---------------------------------------------------------------------------
// JSON value extraction
// ---------------------------------------------------------------------------

/**
 * Pull the `nostr` pubkey and optional relay list out of a Namecoin
 * name value. Supports the simple `"nostr": "hex"` form and the
 * extended `"nostr": { "names": {...}, "relays": {...} }` form used
 * by Amethyst.
 *
 * Returns `null` if no valid pubkey matches the requested local-part.
 */
export function extractNostrFromValue(
  valueJSON: string,
  parsed: ParsedIdentifier,
): { pubkey: string; relays?: string[] } | null {
  let root: Record<string, unknown>
  try {
    root = JSON.parse(valueJSON) as Record<string, unknown>
  } catch {
    return null
  }
  if (typeof root !== 'object' || root === null || Array.isArray(root)) return null
  return extractNostrFromObject(root, parsed)
}

/**
 * Same as {@link extractNostrFromValue} but takes a pre-parsed object.
 * Internal: used by the resolver after fail-closed import/delegate/map
 * traversal, so we don't re-stringify and re-parse the selected record.
 */
function extractNostrFromObject(
  root: Record<string, unknown>,
  parsed: ParsedIdentifier,
): { pubkey: string; relays?: string[] } | null {
  const nostrField = root['nostr']
  if (nostrField === undefined || nostrField === null) return null

  // Simple form: "nostr": "hex-pubkey"
  if (typeof nostrField === 'string') {
    if (parsed.isDomain && parsed.localPart !== '_') return null
    if (!HEX_PUBKEY_RE.test(nostrField)) return null
    return { pubkey: nostrField.toLowerCase() }
  }

  // Extended form: object with "names" and optional "relays".
  if (typeof nostrField !== 'object') return null
  const obj = nostrField as Record<string, unknown>

  if (parsed.isDomain) {
    return extractFromDomainNamesObject(obj, parsed)
  }
  return extractFromIdentityObject(obj, parsed)
}

function extractFromDomainNamesObject(
  obj: Record<string, unknown>,
  parsed: ParsedIdentifier,
): { pubkey: string; relays?: string[] } | null {
  const names = obj['names']
  if (typeof names === 'object' && names !== null && !Array.isArray(names)) {
    const namesMap = names as Record<string, unknown>
    const exact = namesMap[parsed.localPart]
    const underscore = namesMap['_']
    const first = parsed.localPart === '_' ? Object.values(namesMap)[0] : undefined

    let pickedPubkey: string | null = null
    if (typeof exact === 'string' && HEX_PUBKEY_RE.test(exact)) {
      pickedPubkey = exact
    } else if (typeof underscore === 'string' && HEX_PUBKEY_RE.test(underscore)) {
      pickedPubkey = underscore
    } else if (typeof first === 'string' && HEX_PUBKEY_RE.test(first)) {
      pickedPubkey = first
    }

    if (pickedPubkey) {
      const relays = extractRelays(obj, pickedPubkey)
      return relays ? { pubkey: pickedPubkey.toLowerCase(), relays } : { pubkey: pickedPubkey.toLowerCase() }
    }
    if (parsed.localPart !== '_') return null
  }

  // Current Amethyst also accepts a direct pubkey on domain records.
  if (parsed.localPart === '_') {
    const pubkey = obj['pubkey']
    if (typeof pubkey === 'string' && HEX_PUBKEY_RE.test(pubkey)) {
      const relays = extractRelayArray(obj)
      return relays ? { pubkey: pubkey.toLowerCase(), relays } : { pubkey: pubkey.toLowerCase() }
    }
  }
  return null
}

function extractFromIdentityObject(
  obj: Record<string, unknown>,
  _parsed: ParsedIdentifier,
): { pubkey: string; relays?: string[] } | null {
  // Try "pubkey" field first (id/ shape).
  const pk = obj['pubkey']
  if (typeof pk === 'string' && HEX_PUBKEY_RE.test(pk)) {
    const relays = extractRelayArray(obj)
    return relays ? { pubkey: pk.toLowerCase(), relays } : { pubkey: pk.toLowerCase() }
  }

  // Fall back to NIP-05-like "names" with "_" root.
  const names = obj['names']
  if (typeof names === 'object' && names !== null) {
    const underscore = (names as Record<string, unknown>)['_']
    if (typeof underscore === 'string' && HEX_PUBKEY_RE.test(underscore)) {
      const relays = extractRelays(obj, underscore)
      return relays ? { pubkey: underscore.toLowerCase(), relays } : { pubkey: underscore.toLowerCase() }
    }
  }

  return null
}

function extractRelayArray(obj: Record<string, unknown>): string[] | null {
  const raw = obj['relays']
  if (!Array.isArray(raw)) return null
  const relays = raw.filter((relay): relay is string => typeof relay === 'string')
  return relays.length > 0 ? relays : null
}

function extractRelays(obj: Record<string, unknown>, pubkey: string): string[] | null {
  const raw = obj['relays']
  if (typeof raw !== 'object' || raw === null) return null
  const map = raw as Record<string, unknown>
  const candidate = map[pubkey.toLowerCase()] ?? map[pubkey]
  if (!Array.isArray(candidate)) return null
  const relays = candidate.filter((r): r is string => typeof r === 'string')
  return relays.length > 0 ? relays : null
}
