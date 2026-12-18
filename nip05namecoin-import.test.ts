import { test, expect } from 'bun:test'

import {
  expandImports,
  resolveNamecoinRecord,
  NamecoinTraversalError,
  DEFAULT_MAX_DEPTH,
  DEFAULT_MAX_LOOKUPS,
  type NameValueFetcher,
} from './nip05namecoin-import.ts'

// Hermetic parity tests for the resolver used by current Amethyst / Quartz
// 2.37.0. No sockets are opened; referenced names come from this table.
function makeFetcher(table: Record<string, string>): {
  fetcher: NameValueFetcher
  calls: string[]
} {
  const calls: string[] = []
  const fetcher: NameValueFetcher = async name => {
    calls.push(name)
    return Object.prototype.hasOwnProperty.call(table, name) ? table[name] : null
  }
  return { fetcher, calls }
}

test('no import key returns the object unchanged without fetching', async () => {
  const root = { ip: '1.2.3.4' }
  const { fetcher, calls } = makeFetcher({})
  expect(await expandImports(root, fetcher)).toEqual(root)
  expect(calls).toEqual([])
})

test('string shorthand imports fields while importer items win', async () => {
  const root = { import: 'd/lib', ip: '1.1.1.1' }
  const { fetcher } = makeFetcher({
    'd/lib': JSON.stringify({ ip: '9.9.9.9', nostr: { names: { _: 'abc' } } }),
  })
  const expanded = await expandImports(root, fetcher)
  expect(expanded.ip).toBe('1.1.1.1')
  expect(expanded.nostr).toEqual({ names: { _: 'abc' } })
  expect('import' in expanded).toBe(false)
})

test('first import wins over later imports and local record wins over both', async () => {
  const root = { import: [['d/a'], ['d/b']], tag: 'local' }
  const { fetcher } = makeFetcher({
    'd/a': JSON.stringify({ ip: '10.0.0.1', tag: 'from-a', a: true }),
    'd/b': JSON.stringify({ ip: '10.0.0.2', tag: 'from-b', b: true }),
  })
  const expanded = await expandImports(root, fetcher)
  expect(expanded.ip).toBe('10.0.0.1')
  expect(expanded.tag).toBe('local')
  expect(expanded.a).toBe(true)
  expect(expanded.b).toBe(true)
})

test('pair-array shorthand selects a subdomain before merging', async () => {
  const root = { import: ['d/lib', 'relay'] }
  const { fetcher } = makeFetcher({
    'd/lib': JSON.stringify({ ip: '1.1.1.1', map: { relay: { ip: '7.7.7.7', tag: 'selected' } } }),
  })
  const expanded = await expandImports(root, fetcher)
  expect(expanded.ip).toBe('7.7.7.7')
  expect(expanded.tag).toBe('selected')
})

test('all-string arrays are multiple imports when both entries are Namecoin keys', async () => {
  const root = { import: ['d/a', 'd/b'] }
  const { fetcher, calls } = makeFetcher({
    'd/a': JSON.stringify({ first: true, shared: 'a' }),
    'd/b': JSON.stringify({ second: true, shared: 'b' }),
  })
  const expanded = await expandImports(root, fetcher)
  expect(calls).toEqual(['d/a', 'd/b'])
  expect(expanded).toEqual({ first: true, second: true, shared: 'a' })
})

test('null in the importer suppresses the imported value', async () => {
  const root = { import: 'd/lib', ip: null }
  const { fetcher } = makeFetcher({ 'd/lib': JSON.stringify({ ip: '9.9.9.9', other: 'keep' }) })
  const expanded = await expandImports(root, fetcher)
  expect(expanded.ip).toBeNull()
  expect(expanded.other).toBe('keep')
})

test('four import levels are supported', async () => {
  const root = { import: 'd/a' }
  const { fetcher } = makeFetcher({
    'd/a': JSON.stringify({ import: 'd/b', layer: 'a' }),
    'd/b': JSON.stringify({ import: 'd/c', layer: 'b' }),
    'd/c': JSON.stringify({ import: 'd/d', layer: 'c' }),
    'd/d': JSON.stringify({ layer: 'd', deep: 'reached' }),
  })
  const expanded = await expandImports(root, fetcher)
  expect(expanded.layer).toBe('a')
  expect(expanded.deep).toBe('reached')
})

test('depth exhaustion fails closed instead of truncating into local success', async () => {
  const root = { import: 'd/a', local: 'must-not-survive' }
  const { fetcher } = makeFetcher({
    'd/a': JSON.stringify({ import: 'd/b', tag: 'from-a' }),
    'd/b': JSON.stringify({ tag: 'from-b' }),
  })
  await expect(expandImports(root, fetcher, 1)).rejects.toThrow(NamecoinTraversalError)
})

test('default bounds match current Amethyst', () => {
  expect(DEFAULT_MAX_DEPTH).toBe(16)
  expect(DEFAULT_MAX_LOOKUPS).toBe(16)
})

test('failed import fails closed even when a local nostr record exists', async () => {
  const root = { import: 'd/missing', nostr: 'a'.repeat(64) }
  const { fetcher } = makeFetcher({})
  await expect(expandImports(root, fetcher)).rejects.toThrow('Name not found: d/missing')
})

test('malformed imported JSON fails closed', async () => {
  const root = { import: 'd/bad', local: 'must-not-survive' }
  const { fetcher } = makeFetcher({ 'd/bad': '{not-json' })
  await expect(expandImports(root, fetcher)).rejects.toThrow('Malformed JSON value for d/bad')
})

test('fetcher errors fail closed', async () => {
  const root = { import: 'd/explode', local: 'must-not-survive' }
  const fetcher: NameValueFetcher = async () => {
    throw new Error('transport boom')
  }
  await expect(expandImports(root, fetcher)).rejects.toThrow('Failed to fetch d/explode')
})

test('import cycles are rejected with bounded backend lookups', async () => {
  const root = { import: 'd/a', local: 'must-not-survive' }
  const { fetcher, calls } = makeFetcher({
    'd/a': JSON.stringify({ import: 'd/b' }),
    'd/b': JSON.stringify({ import: 'd/a' }),
  })
  await expect(expandImports(root, fetcher)).rejects.toThrow('Cyclic Namecoin reference')
  expect(calls).toEqual(['d/a', 'd/b'])
})

test('empty import array is a no-op', async () => {
  const root = { import: [], ip: '1.1.1.1' }
  const { fetcher, calls } = makeFetcher({})
  const expanded = await expandImports(root, fetcher)
  expect(expanded.ip).toBe('1.1.1.1')
  expect('import' in expanded).toBe(false)
  expect(calls).toEqual([])
})

test('malformed import shape is rejected before fetching', async () => {
  const root = { import: 42, ip: '1.1.1.1' }
  const { fetcher, calls } = makeFetcher({})
  await expect(expandImports(root, fetcher)).rejects.toThrow('Invalid import item')
  expect(calls).toEqual([])
})

test('oversized nested import tuple is rejected before fetching', async () => {
  const root = { import: [['d/lib', '', 'unexpected']] }
  const { fetcher, calls } = makeFetcher({})
  await expect(expandImports(root, fetcher)).rejects.toThrow('Invalid import item')
  expect(calls).toEqual([])
})

test('selector with trailing dot is rejected before fetching', async () => {
  const root = { import: ['d/lib', 'relay.'] }
  const { fetcher, calls } = makeFetcher({ 'd/lib': JSON.stringify({ ip: '1.1.1.1' }) })
  await expect(expandImports(root, fetcher)).rejects.toThrow('Invalid import item')
  expect(calls).toEqual([])
})

test('selector walks the map tree right-to-left in DNS order', async () => {
  const root = { import: ['d/lib', 'a.b'] }
  const { fetcher } = makeFetcher({
    'd/lib': JSON.stringify({ map: { b: { map: { a: { tag: 'leaf-ab' } } } } }),
  })
  expect((await expandImports(root, fetcher)).tag).toBe('leaf-ab')
})

test('selector falls back to wildcard', async () => {
  const root = { import: ['d/lib', 'unknown'] }
  const { fetcher } = makeFetcher({
    'd/lib': JSON.stringify({ map: { '*': { tag: 'wildcard-hit' } } }),
  })
  expect((await expandImports(root, fetcher)).tag).toBe('wildcard-hit')
})

test('map selection only uses own properties for valid special labels', async () => {
  const { fetcher } = makeFetcher({})
  const wildcardOnly = { map: { '*': { selected: 'wildcard' } } }
  for (const label of ['constructor', '__proto__']) {
    expect((await resolveNamecoinRecord('d/example', wildcardOnly, label, fetcher)).selected).toBe('wildcard')
  }

  const ownProto = JSON.parse('{"map":{"*":{"selected":"wildcard"},"__proto__":{"selected":"exact-proto"}}}')
  expect((await resolveNamecoinRecord('d/example', ownProto, '__proto__', fetcher)).selected).toBe('exact-proto')
})

test('default map supplies apex fields but is not a subdomain wildcard or ancestor fallback', async () => {
  const root = { map: { '': { ancestor: true, shared: 'default' }, www: { shared: 'www' } } }
  const { fetcher } = makeFetcher({})
  const apex = await resolveNamecoinRecord('d/example', root, '', fetcher)
  expect(apex.ancestor).toBe(true)
  expect(apex.shared).toBe('default')
  const selected = await resolveNamecoinRecord('d/example', root, 'www', fetcher)
  expect(selected.ancestor).toBeUndefined()
  expect(selected.shared).toBe('www')
  await expect(resolveNamecoinRecord('d/example', root, 'missing', fetcher)).rejects.toThrow(
    'Subdomain selector not found',
  )
})

test('malformed exact map child fails instead of using wildcard', async () => {
  const root = { map: { www: 42, '*': { nostr: 'must-not-be-used' } } }
  const { fetcher } = makeFetcher({})
  await expect(resolveNamecoinRecord('d/example', root, 'www', fetcher)).rejects.toThrow('must be an object or string')
})

test('string map children are legacy IP shorthand with no Nostr fields', async () => {
  const root = { nostr: 'parent', map: { www: '192.0.2.1' } }
  const { fetcher } = makeFetcher({})
  expect(await resolveNamecoinRecord('d/example', root, 'www', fetcher)).toEqual({})
})

test('delegate exclusively replaces the local record', async () => {
  const root = { delegate: 'dd/target', nostr: 'local' }
  const { fetcher } = makeFetcher({ 'dd/target': JSON.stringify({ nostr: 'delegated' }) })
  expect((await expandImports(root, fetcher)).nostr).toBe('delegated')
})

test('delegate without target nostr does not resurrect local nostr', async () => {
  const root = { delegate: 'dd/target', nostr: 'local' }
  const { fetcher } = makeFetcher({ 'dd/target': JSON.stringify({ other: true }) })
  const expanded = await expandImports(root, fetcher)
  expect(expanded.nostr).toBeUndefined()
  expect(expanded.other).toBe(true)
})

test('failed delegation fails closed without local fallback', async () => {
  const root = { delegate: 'dd/missing', nostr: 'local' }
  const { fetcher } = makeFetcher({})
  await expect(expandImports(root, fetcher)).rejects.toThrow('Name not found: dd/missing')
})

test('multiple delegate targets are rejected as ambiguous', async () => {
  const root = { delegate: ['dd/a', 'dd/b'] }
  const { fetcher, calls } = makeFetcher({})
  await expect(expandImports(root, fetcher)).rejects.toThrow('exactly one valid target')
  expect(calls).toEqual([])
})

test('lookup budget is global across imports and includes the apex', async () => {
  const root = { import: [['d/a'], ['d/b']] }
  const { fetcher, calls } = makeFetcher({
    'd/a': JSON.stringify({ a: true }),
    'd/b': JSON.stringify({ b: true }),
  })
  await expect(resolveNamecoinRecord('d/root', root, '', fetcher, { maxLookups: 2 })).rejects.toThrow(
    'Lookup budget exceeded at d/b',
  )
  expect(calls).toEqual(['d/a'])
})

test('diamond imports memoize record lookups', async () => {
  const root = { import: [['d/a'], ['d/b']] }
  const { fetcher, calls } = makeFetcher({
    'd/a': JSON.stringify({ import: 'd/shared', a: true }),
    'd/b': JSON.stringify({ import: 'd/shared', b: true }),
    'd/shared': JSON.stringify({ shared: true }),
  })
  const expanded = await expandImports(root, fetcher)
  expect(expanded.shared).toBe(true)
  expect(calls).toEqual(['d/a', 'd/shared', 'd/b'])
})

test('selected map branch does not evaluate unrelated imports or delegates', async () => {
  const root = {
    map: {
      www: { nostr: 'selected' },
      other: { delegate: 'dd/missing' },
      wildcard: { import: 'd/also-missing' },
    },
  }
  const { fetcher, calls } = makeFetcher({})
  const selected = await resolveNamecoinRecord('d/example', root, 'www', fetcher)
  expect(selected.nostr).toBe('selected')
  expect(calls).toEqual([])
})
