/**
 * Node-only companion to `nostr-tools/nip05namecoin`.
 *
 * The core module is isomorphic (browser + Node) and zero-dep, but
 * some public Namecoin ElectrumX operators still serve self-signed
 * TLS certificates. This module is the practical Node experience: it
 * uses the optional `ws` peer dependency plus `node:tls` to apply
 * normal public-CA validation where available and per-host certificate
 * pins for the self-signed operator.
 *
 * Typical usage — import `queryProfile` / `isValid` from this module
 * (not the core) so they pick up the pinned-cert transport:
 *
 *   import { queryProfile, install } from 'nostr-tools/nip05namecoin-node'
 *
 *   await install() // once at startup
 *   const profile = await queryProfile('testls.bit')
 *
 * Importing this module in a browser is a programming error and will
 * throw a clear error as soon as {@link installPinnedWebSocket} is
 * called. The `ws` dependency is a *peer* dep on purpose — if you do
 * not plan to use this file, you don't need to install it.
 *
 * # Pinning policy
 *
 * Public-CA endpoints use Node's normal trust store and hostname
 * validation. Self-signed endpoints use SHA-256 fingerprint pinning,
 * scoped to each hostname, matching current Amethyst. Hostname
 * verification is replaced by the fingerprint check only on those
 * pinned endpoints because one is an IP literal without a public SAN.
 *
 * # Rotating pinned certificates
 *
 * Refresh the pinned fingerprints (and re-ship) with:
 *
 *   openssl s_client -connect HOST:PORT -servername HOST < /dev/null \
 *     2>/dev/null | openssl x509 -noout -fingerprint -sha256 \
 *     | tr -d : | awk -F= '{print tolower($2)}'
 */

import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'

import {
  useWebSocketImplementation,
  queryProfile as coreQueryProfile,
  isValid as coreIsValid,
  DEFAULT_ELECTRUMX_SERVERS,
  type ElectrumXServer,
} from './nip05namecoin.ts'
import type { ProfilePointer } from './nip19.ts'

/**
 * Node-bound version of {@link coreQueryProfile}. Uses the pinned
 * WebSocket transport installed by this module, regardless of whether
 * the caller's own copy of `nip05namecoin` has a WebSocket configured.
 *
 * Note: `install()` or `installPinnedWebSocket()` must be called
 * before the first invocation. They are idempotent and cheap.
 */
export function queryProfile(
  identifier: string,
  servers?: ElectrumXServer[],
  timeoutMs?: number,
): Promise<ProfilePointer | null> {
  return coreQueryProfile(identifier, servers, timeoutMs)
}

/**
 * Node-bound version of {@link coreIsValid}. See {@link queryProfile}
 * for the install-first requirement.
 */
export function isValid(
  pubkey: string,
  identifier: string,
  servers?: ElectrumXServer[],
  timeoutMs?: number,
): Promise<boolean> {
  return coreIsValid(pubkey, identifier, servers, timeoutMs)
}

// Re-export identifier predicates and the server list so callers that
// want `.bit`-aware routing can do it all through this module.
export {
  isValidIdentifier,
  isDotBit,
  extractNostrFromValue,
  DEFAULT_ELECTRUMX_SERVERS,
  NAMECOIN_LOOKUP_TIMEOUT_MS,
  type ElectrumXServer,
} from './nip05namecoin.ts'

/**
 * SHA-256 fingerprints (hex, lowercase, no separators) of the
 * certificates served by the self-signed endpoints in
 * {@link DEFAULT_ELECTRUMX_SERVERS}. A pinned endpoint must present
 * the fingerprint assigned to that hostname.
 *
 * To refresh, see the module-level docblock.
 */
export const PINNED_SHA256_FINGERPRINTS: readonly string[] = Object.freeze([
  // nmc2.bitcoins.sk:57002/57004 and 46.229.238.187:57002/57004 — expires 2030-10-22
  '8241aeaf153ed52af84087da27c4327a409e60d555267483b80ccfcb94574aae',
])

/**
 * PEM-encoded certificates of the pinned ElectrumX servers. Added to
 * the Node TLS trust store for the duration of the handshake so the
 * self-signed chain validates. The SHA-256 fingerprint check in
 * {@link verifyFingerprint} is the authoritative gate.
 */
export const PINNED_CERTIFICATES_PEM: readonly string[] = Object.freeze([
  // nmc2.bitcoins.sk:57002/57004 and 46.229.238.187:57002/57004 — expires 2030-10-22
  `-----BEGIN CERTIFICATE-----
MIID+TCCAuGgAwIBAgIUdmJGukmfPvqmAYpTfuGcjRoYHJ8wDQYJKoZIhvcNAQEL
BQAwgYsxCzAJBgNVBAYTAlNLMREwDwYDVQQIDAhTbG92YWtpYTETMBEGA1UEBwwK
QnJhdGlzbGF2YTEUMBIGA1UECgwLYml0Y29pbnMuc2sxGTAXBgNVBAMMEG5tYzIu
Yml0Y29pbnMuc2sxIzAhBgkqhkiG9w0BCQEWFGRlYWZib3lAY2ljb2xpbmEub3Jn
MB4XDTIwMTAyNDE5MjQzOVoXDTMwMTAyMjE5MjQzOVowgYsxCzAJBgNVBAYTAlNL
MREwDwYDVQQIDAhTbG92YWtpYTETMBEGA1UEBwwKQnJhdGlzbGF2YTEUMBIGA1UE
CgwLYml0Y29pbnMuc2sxGTAXBgNVBAMMEG5tYzIuYml0Y29pbnMuc2sxIzAhBgkq
hkiG9w0BCQEWFGRlYWZib3lAY2ljb2xpbmEub3JnMIIBIjANBgkqhkiG9w0BAQEF
AAOCAQ8AMIIBCgKCAQEAzBUkZNDfaz7kc28l5tDKohJjekWmz1ynzfGx3ZLsqOZE
c+kNfcMaWU+zT/j0mV6pX6KSH7G9pPAku+8PRdKRq+d63wiJDEjGSaFztQWKW6L1
vTxgCK5gu+Eir3BkTagJObsrLKS+T6qH610/3+btGgoR3lunB5TzCgB/9oQanjDW
zjg2CwmxgR5Iw1Eqfenx7zkSK33FSXSF2SvbUs1Atj2oPU4DLivyrx0RaUmaPemn
cmcpnax+py4pQeB6dJWU1INhzXt3hTJRyoqsSGY3vCECIKIBIkh8GsYjAX4z+Y9y
6pJx0da2b88qPWdsoxaIMvrQiuWknDrSJwAyw2Yd8QIDAQABo1MwUTAdBgNVHQ4E
FgQUT2J83B2/9jxGGdFeWrxMohTzHNwwHwYDVR0jBBgwFoAUT2J83B2/9jxGGdFe
WrxMohTzHNwwDwYDVR0TAQH/BAUwAwEB/zANBgkqhkiG9w0BAQsFAAOCAQEAsbxX
wN8tZaXOybImMZCQS7zfxmKl2IAcqu+R01KPfnIfrFqXPsGDDl3rYLkwh1O4/hYQ
NKNW9KTxoJxuBmAkm7EXQQh1XUUzajdEDqDBVRyvR0Z2MdMYnMSAiiMXMl2wUZnc
QXYftBo0HbtfsaJjImQdDjmlmRPSzE/RW6iUe+1cesKBC7e8nVf69Yu/fxO4m083
VWwAstlWJfk1GyU7jzVc8svealg/oIiDoOMe6CFSLx1BDv2FeHSpRdqd3fn+AC73
bK2N2smrHUOQnFijuiFw3WOrjERi0eMhjVNfVu9W9ZYa/Wd6SdIzV55LbG+NpmSf
5W7ix41hRvdT6cTAJA==
-----END CERTIFICATE-----`,
])

/** PEM certificates accepted for each self-signed hostname. */
export const PINNED_CERTIFICATES_BY_HOST: Record<string, readonly string[]> = {
  'nmc2.bitcoins.sk': [PINNED_CERTIFICATES_PEM[0]],
  '46.229.238.187': [PINNED_CERTIFICATES_PEM[0]],
}

/** SHA-256 fingerprints accepted for each self-signed hostname. */
export const PINNED_FINGERPRINTS_BY_HOST: Record<string, readonly string[]> = {
  'nmc2.bitcoins.sk': [PINNED_SHA256_FINGERPRINTS[0]],
  '46.229.238.187': [PINNED_SHA256_FINGERPRINTS[0]],
}

/**
 * List of hostnames (exact match, case-insensitive) that this transport
 * may contact. Each must use either public-CA validation or a host-scoped
 * pin. This prevents accidental connections to unrelated services.
 *
 * Mutable on purpose so advanced callers can plug in a private server.
 * Add its hostname here and either add it to {@link CA_TRUSTED_HOSTNAMES}
 * or configure both host-scoped pin maps above.
 */
export const ALLOWED_HOSTNAMES: Set<string> = new Set(
  DEFAULT_ELECTRUMX_SERVERS.map((s: ElectrumXServer) => s.host.toLowerCase()),
)

/** Hosts that use ordinary public-CA and hostname validation. */
export const CA_TRUSTED_HOSTNAMES: Set<string> = new Set(['electrumx.testls.space', 'electrumx2.testls.space'])

class BrowserEnvironmentError extends Error {
  constructor() {
    super(
      'nostr-tools/nip05namecoin-node is a Node-only module. Import `nostr-tools/nip05namecoin` directly in the browser and supply a WebSocket implementation via `useWebSocketImplementation`.',
    )
    this.name = 'BrowserEnvironmentError'
  }
}

class MissingWsDependencyError extends Error {
  constructor(cause?: unknown) {
    super(
      'nostr-tools/nip05namecoin-node requires the optional peer dependency `ws`. Install it with `npm install ws` (or `bun add ws`). Underlying error: ' +
        (cause instanceof Error ? cause.message : String(cause)),
    )
    this.name = 'MissingWsDependencyError'
  }
}

function isNodeLike(): boolean {
  // Node and Bun expose `process.versions.node`. Browsers do not.
  return (
    typeof process !== 'undefined' &&
    typeof (process as unknown as { versions?: Record<string, string> }).versions === 'object' &&
    typeof (process as unknown as { versions: Record<string, string> }).versions.node === 'string'
  )
}

/**
 * Build the WebSocket wrapper class around the loaded `ws` module.
 *
 * Trust policy:
 *  - CA-trusted hosts use Node's standard CA and hostname checks.
 *  - Pinned hosts trust only their own PEM bundle and SHA-256 pin.
 *  - `rejectUnauthorized: true` stays enabled for both paths.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function buildPinnedWebSocketClass(WS: any) {
  return class PinnedWebSocket extends WS {
    constructor(url: string | URL, protocols?: string | string[]) {
      const parsed = typeof url === 'string' ? new URL(url) : url
      const host = parsed.hostname.toLowerCase()
      if (!ALLOWED_HOSTNAMES.has(host)) {
        throw new Error(
          `nip05namecoin-node: refusing to connect to non-allowed host ${host}. Configure public-CA trust or a host-scoped pin first.`,
        )
      }
      const caTrusted = CA_TRUSTED_HOSTNAMES.has(host)
      const pinnedPems = PINNED_CERTIFICATES_BY_HOST[host]
      const pinnedFingerprints = PINNED_FINGERPRINTS_BY_HOST[host]
      if (!caTrusted && (!pinnedPems?.length || !pinnedFingerprints?.length)) {
        throw new Error(`nip05namecoin-node: no trust policy configured for ${host}`)
      }
      const opts: Record<string, unknown> = { rejectUnauthorized: true }
      if (!caTrusted) {
        opts.ca = pinnedPems
        opts.checkServerIdentity = (_servername: string, cert: { raw?: Uint8Array; fingerprint256?: string }) => {
          return verifyFingerprint(cert, host)
            ? undefined
            : new Error(`nip05namecoin-node: pinned fingerprint mismatch for ${host}`)
        }
      }
      super(parsed.toString(), protocols, opts)
    }
  }
}

/**
 * Install a pinned-cert `WebSocket` implementation as the transport
 * used by this module's {@link queryProfile}. Async because it
 * dynamically imports the optional `ws` peer dependency. Safe to
 * call multiple times; subsequent calls replace the previous
 * installation.
 *
 * Throws in non-Node environments or when `ws` is not installed.
 */
export async function install(): Promise<void> {
  if (!isNodeLike()) throw new BrowserEnvironmentError()

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let WS: any
  try {
    const mod = await import('ws')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    WS = (mod as any).default ?? mod
  } catch (err) {
    throw new MissingWsDependencyError(err)
  }

  useWebSocketImplementation(buildPinnedWebSocketClass(WS))
}

/**
 * Synchronous alias for {@link install} that works under CommonJS
 * runtimes where `require('ws')` is available synchronously. In pure
 * ESM runtimes this throws {@link MissingWsDependencyError} — use
 * {@link install} instead.
 */
export function installPinnedWebSocket(): void {
  if (!isNodeLike()) throw new BrowserEnvironmentError()

  let WS: unknown
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const req: any = getCreateRequire()
    if (!req) throw new Error('createRequire is unavailable in this runtime (use install() instead in pure ESM)')
    WS = req('ws')
  } catch (err) {
    throw new MissingWsDependencyError(err)
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const WSCtor: any = (WS as any).default ?? WS
  useWebSocketImplementation(buildPinnedWebSocketClass(WSCtor))
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function getCreateRequire(): any {
  try {
    // Eval-shielded require so esbuild's ESM build doesn't inline a
    // "Dynamic require of ... is not supported" shim here.
    // eslint-disable-next-line @typescript-eslint/no-implied-eval,no-new-func
    const nodeRequire = new Function('return require')()
    if (typeof nodeRequire !== 'function') return null
    const mod = nodeRequire('node:module') as typeof import('node:module')
    // esbuild's CJS output replaces import.meta with an empty object.
    // Use the real CJS filename there and import.meta.url in native ESM.
    const base = typeof import.meta.url === 'string' ? import.meta.url : __filename
    return mod.createRequire(base)
  } catch {
    return null
  }
}

/**
 * Exposed for tests / advanced callers. Given a Node.js
 * `tls.PeerCertificate`-shaped object (needs either `fingerprint256`
 * or `raw`), returns `true` iff its SHA-256 fingerprint is one of
 * the pinned values.
 */
export function verifyFingerprint(cert: { raw?: Uint8Array; fingerprint256?: string }, hostname?: string): boolean {
  const fp = normalizeFingerprint(cert)
  if (!fp) return false
  const accepted = hostname ? PINNED_FINGERPRINTS_BY_HOST[hostname.toLowerCase()] : PINNED_SHA256_FINGERPRINTS
  return accepted?.includes(fp) ?? false
}

function normalizeFingerprint(cert: { raw?: Uint8Array; fingerprint256?: string }): string | null {
  if (cert && typeof cert.fingerprint256 === 'string' && cert.fingerprint256.length > 0) {
    return cert.fingerprint256.replace(/:/g, '').toLowerCase()
  }
  if (cert && cert.raw instanceof Uint8Array && cert.raw.length > 0) {
    // Use the already-required noble dependency so raw-DER verification
    // works identically in native ESM, CJS, Bun, and bundled output.
    return bytesToHex(sha256(cert.raw))
  }
  return null
}
