/**
 * Fail-closed traversal for Namecoin Domain Name Objects.
 *
 * Ported from the NamecoinImportResolver used by current Amethyst (Quartz
 * 2.37.0). It handles ifa-0001 imports, ncdns delegates, default maps, and
 * DNS-ordered subdomain selectors without evaluating unrelated branches.
 *
 * A failed lookup, malformed record, cycle, or exhausted bound rejects the
 * traversal. Local items are never used as a fallback for a failed import or
 * delegate. The importing object's items win, followed by the FIRST import.
 *
 * Spec: https://github.com/namecoin/proposals/blob/master/ifa-0001.md
 */

export type JsonObject = Record<string, unknown>

/** Return a raw Namecoin value JSON string, or null when it is unavailable. */
export type NameValueFetcher = (namecoinName: string) => Promise<string | null>

/** Combined import/delegate/map depth and backend lookup bounds. */
export const DEFAULT_MAX_DEPTH = 16
export const DEFAULT_MAX_LOOKUPS = 16

export type NamecoinResolutionLimits = {
  maxDepth?: number
  maxLookups?: number
}

export class NamecoinTraversalError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'NamecoinTraversalError'
  }
}

type ImportOp = {
  name: string
  selector: string[]
}

/**
 * Resolve an already-fetched apex record through the selected map path and
 * its imports/delegates. The apex counts as the first backend lookup.
 */
export async function resolveNamecoinRecord(
  rootName: string,
  root: JsonObject,
  selector: string,
  fetcher: NameValueFetcher,
  limits: NamecoinResolutionLimits = {},
): Promise<JsonObject> {
  const labels = parseNamecoinSelector(selector)
  if (labels === null) throw new NamecoinTraversalError(`Invalid subdomain selector: ${selector}`)
  const traversal = new NamecoinTraversal(fetcher, limits)
  traversal.seedRoot(rootName, root)
  return traversal.resolveReference(rootName, labels, 0)
}

/**
 * Expand an in-memory object's imports and delegates. This compatibility
 * helper is useful for tests and callers that already have the root object.
 * New network-backed callers should use {@link resolveNamecoinRecord} so the
 * apex participates in cycle detection and the global lookup budget.
 */
export async function expandImports(
  root: JsonObject,
  fetcher: NameValueFetcher,
  maxDepth: number = DEFAULT_MAX_DEPTH,
): Promise<JsonObject> {
  if (!isPlainObject(root)) throw new NamecoinTraversalError('Top-level value must be a JSON object')
  const traversal = new NamecoinTraversal(fetcher, { maxDepth })
  return traversal.resolveObject(root, '<root>', [], 0)
}

class NamecoinTraversal {
  private readonly maxDepth: number
  private readonly maxLookups: number
  private readonly lookupMemo = new Map<string, Promise<JsonObject>>()
  private readonly resolutionMemo = new Map<string, JsonObject>()
  private readonly activeReferences = new Set<string>()
  private lookupCount = 0

  constructor(
    private readonly fetcher: NameValueFetcher,
    limits: NamecoinResolutionLimits,
  ) {
    this.maxDepth = limits.maxDepth ?? DEFAULT_MAX_DEPTH
    this.maxLookups = limits.maxLookups ?? DEFAULT_MAX_LOOKUPS
    if (!Number.isInteger(this.maxDepth) || this.maxDepth < 1) {
      throw new NamecoinTraversalError('maxDepth must be a positive integer')
    }
    if (!Number.isInteger(this.maxLookups) || this.maxLookups < 1) {
      throw new NamecoinTraversalError('maxLookups must be a positive integer')
    }
  }

  seedRoot(name: string, root: JsonObject): void {
    this.lookupMemo.set(name, Promise.resolve(root))
    this.lookupCount = 1
  }

  async resolveReference(name: string, selector: string[], depth: number): Promise<JsonObject> {
    if (depth > this.maxDepth) throw new NamecoinTraversalError(`Traversal depth exceeded at ${name}`)

    const selectorText = selector.join('.')
    const visitKey = `${name}|${selectorText}`
    const memoKey = `${visitKey}@${depth}`
    const memoized = this.resolutionMemo.get(memoKey)
    if (memoized !== undefined) return memoized
    if (this.activeReferences.has(visitKey)) {
      throw new NamecoinTraversalError(`Cyclic Namecoin reference: ${visitKey}`)
    }

    this.activeReferences.add(visitKey)
    try {
      const record = await this.lookupRecord(name)
      const resolved = await this.resolveObject(record, name, selector, depth)
      this.resolutionMemo.set(memoKey, resolved)
      return resolved
    } finally {
      this.activeReferences.delete(visitKey)
    }
  }

  private lookupRecord(name: string): Promise<JsonObject> {
    const memoized = this.lookupMemo.get(name)
    if (memoized !== undefined) return memoized
    if (this.lookupCount >= this.maxLookups) {
      throw new NamecoinTraversalError(`Lookup budget exceeded at ${name}`)
    }
    this.lookupCount++

    const pending = (async (): Promise<JsonObject> => {
      let raw: string | null
      try {
        raw = await this.fetcher(name)
      } catch {
        throw new NamecoinTraversalError(`Failed to fetch ${name}`)
      }
      if (raw === null) throw new NamecoinTraversalError(`Name not found: ${name}`)

      let value: unknown
      try {
        value = JSON.parse(raw)
      } catch {
        throw new NamecoinTraversalError(`Malformed JSON value for ${name}`)
      }
      if (!isPlainObject(value)) {
        throw new NamecoinTraversalError(`Top-level value for ${name} must be a JSON object`)
      }
      return value
    })()

    this.lookupMemo.set(name, pending)
    return pending
  }

  async resolveObject(raw: JsonObject, currentName: string, selector: string[], depth: number): Promise<JsonObject> {
    if (depth > this.maxDepth) throw new NamecoinTraversalError(`Traversal depth exceeded at ${currentName}`)

    // ncdns delegate semantics are exclusive: local records are ignored.
    if (Object.prototype.hasOwnProperty.call(raw, 'delegate') && raw.delegate !== null) {
      const operations = parseOperations(raw.delegate)
      if (operations === null || operations.length !== 1) {
        throw new NamecoinTraversalError(`Delegate for ${currentName} requires exactly one valid target`)
      }
      const op = operations[0]
      // Select the delegate's own selector, then the path relative to it.
      return this.resolveReference(op.name, [...selector, ...op.selector], depth + 1)
    }

    const withDefaults = await this.expandDefaultMap(raw, currentName, depth)
    const merged = await this.expandImports(withDefaults, currentName, depth)
    return this.selectSubdomain(merged, currentName, selector, depth)
  }

  private async expandDefaultMap(obj: JsonObject, currentName: string, depth: number): Promise<JsonObject> {
    if (!Object.prototype.hasOwnProperty.call(obj, 'map') || obj.map === null) return obj
    if (!isPlainObject(obj.map)) throw new NamecoinTraversalError(`map item for ${currentName} must be an object`)

    const map = obj.map
    if (!Object.prototype.hasOwnProperty.call(map, '')) return obj
    const defaultElement = map['']
    const withoutDefault = removeDefaultMapEntry(obj, map)
    if (defaultElement === null) return withoutDefault

    // String map children are the legacy IP shorthand and contribute no
    // Nostr fields. Other non-object values are malformed.
    const defaultObject = mapChildObject(defaultElement, currentName, 'default map child')
    const expanded = await this.resolveObject(defaultObject, currentName, [], depth + 1)
    return mergeImporterWins(withoutDefault, expanded)
  }

  private async expandImports(obj: JsonObject, currentName: string, depth: number): Promise<JsonObject> {
    if (!Object.prototype.hasOwnProperty.call(obj, 'import')) return obj
    if (obj.import === null) return removeKey(obj, 'import')
    const operations = parseOperations(obj.import)
    if (operations === null) throw new NamecoinTraversalError(`Invalid import item for ${currentName}`)

    let accumulator: JsonObject = {}
    for (const op of operations) {
      const imported = await this.resolveReference(op.name, op.selector, depth + 1)
      // IFA-0001: direct items win, then the FIRST import.
      accumulator = mergeImporterWins(accumulator, imported)
    }
    return mergeImporterWins(removeKey(obj, 'import'), accumulator)
  }

  private async selectSubdomain(
    obj: JsonObject,
    currentName: string,
    selector: string[],
    depth: number,
  ): Promise<JsonObject> {
    if (selector.length === 0) return obj
    if (!Object.prototype.hasOwnProperty.call(obj, 'map') || obj.map === null) {
      throw new NamecoinTraversalError(`Subdomain selector not found for ${currentName}: ${selector.join('.')}`)
    }
    if (!isPlainObject(obj.map)) throw new NamecoinTraversalError(`map item for ${currentName} must be an object`)

    const label = selector[selector.length - 1]
    const exact =
      Object.prototype.hasOwnProperty.call(obj.map, label) && obj.map[label] !== null ? obj.map[label] : undefined
    const wildcard =
      Object.prototype.hasOwnProperty.call(obj.map, '*') && obj.map['*'] !== null ? obj.map['*'] : undefined
    const child = exact ?? wildcard
    if (child === undefined) {
      throw new NamecoinTraversalError(`Subdomain selector not found for ${currentName}: ${selector.join('.')}`)
    }

    const childObject = mapChildObject(child, currentName, `map child ${label}`)
    return this.resolveObject(childObject, currentName, selector.slice(0, -1), depth + 1)
  }
}

function parseOperations(item: unknown): ImportOp[] | null {
  if (typeof item === 'string') {
    const op = operation(item, '')
    return op === null ? null : [op]
  }
  if (!Array.isArray(item)) return null
  if (item.length === 0) return []

  if (item.every(entry => typeof entry === 'string')) {
    const strings = item as string[]
    // Keep the legacy [name, selector] shorthand only when the second
    // string cannot itself be a Namecoin key. Otherwise all strings are
    // separate imports, as specified by ifa-0001.
    if (strings.length === 2 && looksLikeNamecoinKey(strings[0]) && !looksLikeNamecoinKey(strings[1])) {
      const op = operation(strings[0], strings[1])
      return op === null ? null : [op]
    }
    const operations: ImportOp[] = []
    for (const name of strings) {
      const op = operation(name, '')
      if (op === null) return null
      operations.push(op)
    }
    return operations
  }

  const operations: ImportOp[] = []
  for (const entry of item) {
    if (!Array.isArray(entry) || entry.length < 1 || entry.length > 2) return null
    if (typeof entry[0] !== 'string') return null
    if (entry.length === 2 && typeof entry[1] !== 'string') return null
    const op = operation(entry[0], entry.length === 2 ? entry[1] : '')
    if (op === null) return null
    operations.push(op)
  }
  return operations
}

function operation(name: string, selector: string): ImportOp | null {
  if (!isValidNamecoinReference(name)) return null
  const labels = parseNamecoinSelector(selector, true)
  return labels === null ? null : { name, selector: labels }
}

export function parseNamecoinSelector(selector: string, allowWildcard = false): string[] | null {
  if (selector.length === 0) return []
  if (selector.length > 253 || selector.startsWith('.') || selector.endsWith('.')) return null
  const labels = selector.toLowerCase().split('.')
  if (labels.some(label => !isValidNamecoinMapLabel(label, allowWildcard))) return null
  return labels
}

export function isValidNamecoinApex(label: string): boolean {
  return (
    label.length >= 1 &&
    label.length <= 63 &&
    /^(?:xn--)?[a-z0-9]+(?:-[a-z0-9]+)*$/.test(label) &&
    !/^[0-9]+$/.test(label)
  )
}

export function isValidNamecoinMapLabel(label: string, allowWildcard = false): boolean {
  return (
    (allowWildcard && label === '*') ||
    (label.length >= 1 && label.length <= 63 && /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/.test(label))
  )
}

export function isValidNamecoinReference(name: string): boolean {
  if (name.length < 3 || name.length > 255 || !name.includes('/') || name.toLowerCase().endsWith('.bit')) {
    return false
  }
  if (
    !Array.from(name).every(char => {
      const code = char.charCodeAt(0)
      return code >= 33 && code <= 126
    })
  ) {
    return false
  }
  return name.startsWith('d/') ? isValidNamecoinApex(name.slice(2)) : true
}

function looksLikeNamecoinKey(value: string): boolean {
  return value.includes('/') && isValidNamecoinReference(value)
}

function mapChildObject(value: unknown, currentName: string, description: string): JsonObject {
  if (isPlainObject(value)) return value
  if (typeof value === 'string') return {}
  throw new NamecoinTraversalError(`${description} for ${currentName} must be an object or string`)
}

function mergeImporterWins(importer: JsonObject, imported: JsonObject): JsonObject {
  const importedKeys = Object.keys(imported)
  const importerKeys = Object.keys(importer)
  if (importedKeys.length === 0) return importer
  if (importerKeys.length === 0) return imported
  const out: JsonObject = {}
  for (const key of importedKeys) out[key] = imported[key]
  for (const key of importerKeys) out[key] = importer[key]
  return out
}

function removeDefaultMapEntry(obj: JsonObject, map: JsonObject): JsonObject {
  const newMap: JsonObject = {}
  for (const key of Object.keys(map)) {
    if (key.length > 0) newMap[key] = map[key]
  }
  return replaceKey(obj, 'map', newMap)
}

function removeKey(obj: JsonObject, keyToRemove: string): JsonObject {
  if (!Object.prototype.hasOwnProperty.call(obj, keyToRemove)) return obj
  const out: JsonObject = {}
  for (const key of Object.keys(obj)) {
    if (key !== keyToRemove) out[key] = obj[key]
  }
  return out
}

function replaceKey(obj: JsonObject, keyToReplace: string, value: unknown): JsonObject {
  const out: JsonObject = {}
  for (const key of Object.keys(obj)) out[key] = key === keyToReplace ? value : obj[key]
  return out
}

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
