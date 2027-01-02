import { test, expect } from 'bun:test'

import { BunkerSigner, createNostrConnectURI, queryBunkerProfile, useFetchImplementation } from './nip46.ts'
import { generateSecretKey, getPublicKey, finalizeEvent } from './pure.ts'
import { getConversationKey, encrypt, decrypt } from './nip44.ts'
import { NostrConnect } from './kinds.ts'
import { EventTemplate } from './core.ts'
import { Server } from 'mock-socket'
import { SimplePool, useWebSocketImplementation } from './pool.ts'
import { MockWebSocketClient } from './test-helpers.ts'

const clientSecretKey = generateSecretKey()
const clientPubkey = getPublicKey(clientSecretKey)

test('createNostrConnectURI always includes the secret', () => {
  const uri = new URL(createNostrConnectURI({ clientPubkey, relays: ['wss://relay.example.com'], secret: 'hunter2' }))

  expect(uri.searchParams.get('secret')).toEqual('hunter2')
})

test('fromURI rejects a URI without a secret', async () => {
  const uri = `nostrconnect://${clientPubkey}?relay=wss://relay.example.com`

  // otherwise a bunker replying `{"result": null}` would match `get('secret')`
  // and become the signer for this client
  await expect(BunkerSigner.fromURI(clientSecretKey, uri)).rejects.toThrow(/no secret/)
})

test('fromURI rejects a URI with an empty secret', async () => {
  const uri = `nostrconnect://${clientPubkey}?relay=wss://relay.example.com&secret=`

  await expect(BunkerSigner.fromURI(clientSecretKey, uri)).rejects.toThrow(/no secret/)
})

//
// a fake pool that acts as the remote signer: it decrypts each request with the
// conversation key and feeds back a response built by the `respond` function
//
type Request = { id: string; method: string; params: string[] }
type Response = { result?: any; error?: any } | undefined

function mockBunker(opts: { publish?: 'ok' | 'fail' } = {}) {
  const bunkerSecretKey = generateSecretKey()
  const bunkerPubkey = getPublicKey(bunkerSecretKey)
  const convKey = getConversationKey(clientSecretKey, bunkerPubkey)

  let respond: (req: Request) => Response = () => ({ result: 'ack' })
  const subs: { open: boolean; deliver: (content: string) => void; close: () => void }[] = []

  const event = (content: string) =>
    ({
      id: '0'.repeat(64),
      pubkey: bunkerPubkey,
      created_at: Math.floor(Date.now() / 1000),
      kind: NostrConnect,
      tags: [['p', clientPubkey]],
      content,
      sig: '0'.repeat(128),
    }) as any

  const pool = {
    subscribe(_relays: string[], _filter: any, handlers: any) {
      const sub = {
        open: true,
        deliver(content: string) {
          if (!sub.open) return
          const p = handlers.onevent(event(content))
          if (p?.catch) p.catch(() => {})
        },
        close() {
          if (!sub.open) return
          sub.open = false
          handlers.onclose([{ url: 'wss://mock', reason: 'closed' }])
        },
      }
      subs.push(sub)
      return { close: sub.close }
    },
    publish(_relays: string[], ev: any) {
      if (opts.publish === 'fail') return [Promise.reject(new Error('relay unreachable'))]
      const req: Request = JSON.parse(decrypt(ev.content, convKey))
      const res = respond(req)
      if (res) subs[subs.length - 1].deliver(encrypt(JSON.stringify({ id: req.id, ...res }), convKey))
      return [Promise.resolve(ev.id)]
    },
  }

  return {
    bunkerSecretKey,
    bunkerPubkey,
    pool: pool as any,
    /** every subscription opened so far, oldest first */
    subs,
    get opened() {
      return subs.length
    },
    /** what the bunker answers to each request */
    setResponse(fn: (req: Request) => Response) {
      respond = fn
    },
    /** push a raw (possibly garbage) payload as if the bunker had sent it */
    send(content: string) {
      subs[subs.length - 1].deliver(content)
    },
    closeSub() {
      subs[subs.length - 1].close()
    },
    signer(params: any = {}) {
      return BunkerSigner.fromBunker(
        clientSecretKey,
        { relays: ['wss://mock'], pubkey: bunkerPubkey, secret: 'sec' },
        { pool, ...params },
      )
    },
  }
}

const template = (content: string): EventTemplate => ({
  kind: 1,
  content,
  tags: [],
  created_at: Math.floor(Date.now() / 1000),
})

test('a failed sign_event does not affect the next one', async () => {
  const bunker = mockBunker()
  const signer = bunker.signer()
  let first = true
  bunker.setResponse(req =>
    req.method === 'sign_event'
      ? first
        ? ((first = false), { error: 'user rejected' })
        : { result: JSON.stringify(finalizeEvent(template('ok') as any, bunker.bunkerSecretKey)) }
      : { result: 'ack' },
  )

  await expect(signer.signEvent(template('rejected'))).rejects.toThrow('user rejected')
  const signed = await signer.signEvent(template('ok'))
  expect(signed.content).toEqual('ok')
})

test('a failed sign_event rejects with an Error, not a string', async () => {
  const bunker = mockBunker()
  const signer = bunker.signer()
  bunker.setResponse(() => ({ error: 'user rejected' }))

  const err: any = await signer.signEvent(template('x')).catch(e => e)
  expect(err).toBeInstanceOf(Error)
  expect(err.message).toEqual('user rejected')
})

test('a response with a null result rejects instead of hanging', async () => {
  const bunker = mockBunker()
  const signer = bunker.signer()
  bunker.setResponse(() => ({ result: null }))

  await expect(signer.signEvent(template('x'))).rejects.toThrow(/neither result nor error/)
})

test('a response with an empty string result is a valid answer', async () => {
  const bunker = mockBunker()
  const signer = bunker.signer()
  bunker.setResponse(() => ({ result: '' }))

  expect(await signer.nip04Decrypt('somepubkey', 'ciphertext')).toEqual('')
})

test('undecryptable events are ignored and do not break pending requests', async () => {
  const bunker = mockBunker()
  const signer = bunker.signer({ timeout: 200 })
  bunker.setResponse(() => undefined) // the bunker never answers on its own

  const pending = signer.signEvent(template('x'))
  // 24133 events from the signer that aren't valid answers for this conversation
  bunker.send('not-nip44-garbage')
  bunker.send(encrypt('not json', getConversationKey(clientSecretKey, bunker.bunkerPubkey)))
  bunker.send(encrypt(JSON.stringify({ result: 'ack' }), getConversationKey(clientSecretKey, bunker.bunkerPubkey)))
  bunker.send(
    encrypt(
      JSON.stringify({ id: 'some-other-id', result: 'ack' }),
      getConversationKey(clientSecretKey, bunker.bunkerPubkey),
    ),
  )

  await expect(pending).rejects.toThrow(/timeout after 200ms/)

  // and the signer is still usable
  bunker.setResponse(() => ({ result: JSON.stringify(finalizeEvent(template('ok') as any, bunker.bunkerSecretKey)) }))
  expect((await signer.signEvent(template('y'))).content).toEqual('ok')
})

test('an auth_url with no onauth callback rejects instead of hanging', async () => {
  const bunker = mockBunker()
  const signer = bunker.signer({ timeout: 0 }) // no timeout: this must fail on its own
  bunker.setResponse(() => ({ result: 'auth_url', error: 'https://auth.example.com' }))

  await expect(signer.signEvent(template('x'))).rejects.toThrow(/no onauth\(\) callback configured/)
})

test('an auth_url with an onauth callback keeps the request pending until the real answer', async () => {
  const bunker = mockBunker()
  let authUrl: string | undefined
  let pendingId: string | undefined
  const signer = bunker.signer({ timeout: 0, onauth: (url: string) => (authUrl = url) })
  bunker.setResponse(req => {
    pendingId = req.id
    return { result: 'auth_url', error: 'https://auth.example.com' }
  })

  const pending = signer.signEvent(template('x'))
  expect(authUrl).toEqual('https://auth.example.com')

  // the user logs in and the bunker answers the same request again
  const signed = JSON.stringify(finalizeEvent(template('ok') as any, bunker.bunkerSecretKey))
  bunker.send(
    encrypt(
      JSON.stringify({ id: pendingId, result: signed }),
      getConversationKey(clientSecretKey, bunker.bunkerPubkey),
    ),
  )

  expect((await pending).content).toEqual('ok')
})

test('a request that is never answered times out', async () => {
  const bunker = mockBunker()
  const signer = bunker.signer({ timeout: 50 })
  bunker.setResponse(() => undefined)

  await expect(signer.signEvent(template('x'))).rejects.toThrow(/timeout after 50ms waiting for "sign_event"/)
})

test('a failed publish rejects with a readable error and cleans up', async () => {
  const bunker = mockBunker({ publish: 'fail' })
  const signer = bunker.signer({ timeout: 0 })

  await expect(signer.signEvent(template('x'))).rejects.toThrow(
    /failed to send "sign_event" to any relay: .*relay unreachable/,
  )
  expect(Object.keys((signer as any).listeners)).toHaveLength(0)
  expect(Object.keys((signer as any).waitingForAuth)).toHaveLength(0)
})

test('a closed subscription rejects pending requests but the signer keeps working', async () => {
  const bunker = mockBunker()
  const signer = bunker.signer({ timeout: 0 })
  bunker.setResponse(() => undefined)

  const pending = signer.signEvent(template('x'))
  bunker.closeSub()
  await expect(pending).rejects.toThrow(/subscription to the remote signer was closed/)

  // a new request gets a new subscription
  bunker.setResponse(() => ({ result: JSON.stringify(finalizeEvent(template('ok') as any, bunker.bunkerSecretKey)) }))
  expect((await signer.signEvent(template('y'))).content).toEqual('ok')
  expect(bunker.opened).toEqual(2)
})

test('settled requests leave no listeners behind', async () => {
  const bunker = mockBunker()
  const signer = bunker.signer()
  bunker.setResponse(req => ({ result: req.method === 'ping' ? 'pong' : 'pubkey' }))

  for (let i = 0; i < 20; i++) await signer.ping()
  await signer.getPublicKey()

  expect(Object.keys((signer as any).listeners)).toHaveLength(0)
  expect(Object.keys((signer as any).waitingForAuth)).toHaveLength(0)
})

test('close() rejects pending requests', async () => {
  const bunker = mockBunker()
  const signer = bunker.signer({ timeout: 0 })
  bunker.setResponse(() => undefined)

  const pending = signer.signEvent(template('x'))
  await signer.close()
  await expect(pending).rejects.toThrow(/signer was closed/)
})

test('queryBunkerProfile reads relays from nostr.json', async () => {
  const pk = '3bf0c63fcb93463407af97a5e5ee64fa883d107ef9e558472c4eb9aaaefa459d'
  const files: Record<string, any> = {
    // current NIP-46 layout: "nip46": { "relays": [...] }
    'https://signer.example/.well-known/nostr.json?name=_': {
      names: { _: pk },
      nip46: { relays: ['wss://relay.signer.example'], nostrconnect_url: 'https://signer.example/<nostrconnect>' },
    },
    // older layout: "nip46": { "<pubkey>": [...] }
    'https://old.example/.well-known/nostr.json?name=_': {
      names: { _: pk },
      nip46: { [pk]: ['wss://relay.old.example'] },
    },
    'https://norelays.example/.well-known/nostr.json?name=_': {
      names: { _: pk },
    },
  }
  useFetchImplementation(async (url: string) => ({ json: async () => files[url] }))

  expect(await queryBunkerProfile('_@signer.example')).toEqual({
    pubkey: pk,
    relays: ['wss://relay.signer.example'],
    secret: null,
  })
  expect(await queryBunkerProfile('_@old.example')).toEqual({
    pubkey: pk,
    relays: ['wss://relay.old.example'],
    secret: null,
  })
  expect(await queryBunkerProfile('_@norelays.example')).toEqual({ pubkey: pk, relays: [], secret: null })

  // a name that is not in the file has no bunker
  expect(await queryBunkerProfile('bob@signer.example')).toBeNull()
})

test('connect() sends requested permissions and client metadata in NIP-46 order', async () => {
  const bunker = mockBunker()
  const signer = bunker.signer()
  const requests: Request[] = []
  bunker.setResponse(req => {
    requests.push(req)
    return { result: 'ack' }
  })
  const clientMetadata = { name: 'Test Client', url: 'https://client.example' }

  await signer.connect(clientMetadata, ['sign_event:1', 'nip44_encrypt'])

  expect(requests).toHaveLength(1)
  expect(requests[0].method).toEqual('connect')
  expect(requests[0].params).toEqual([
    bunker.bunkerPubkey,
    'sec',
    'sign_event:1,nip44_encrypt',
    JSON.stringify(clientMetadata),
  ])
  await signer.close()
})

test('connect() sends permissions without client metadata', async () => {
  const bunker = mockBunker()
  const signer = bunker.signer()
  const requests: Request[] = []
  bunker.setResponse(req => {
    requests.push(req)
    return { result: 'ack' }
  })

  await signer.connect(undefined, ['sign_event:1'])

  expect(requests[0].params).toEqual([bunker.bunkerPubkey, 'sec', 'sign_event:1'])
  await signer.close()
})

test('connect() keeps sending client metadata when no permissions are requested', async () => {
  const bunker = mockBunker()
  const signer = bunker.signer()
  const requests: Request[] = []
  bunker.setResponse(req => {
    requests.push(req)
    return { result: 'ack' }
  })
  const clientMetadata = { name: 'Test Client' }

  await signer.connect(clientMetadata)

  expect(requests[0].params).toEqual([bunker.bunkerPubkey, 'sec', '', JSON.stringify(clientMetadata)])
  await signer.close()
})

test('switchRelays ignores the order of the relays', async () => {
  const bunker = mockBunker()
  const relays = ['wss://b.example.com', 'wss://a.example.com']
  const signer = BunkerSigner.fromBunker(
    clientSecretKey,
    { relays, pubkey: bunker.bunkerPubkey, secret: 'sec' },
    { pool: bunker.pool },
  )

  for (const answer of [relays, [...relays].reverse()]) {
    bunker.setResponse(() => ({ result: JSON.stringify(answer) }))
    expect(await signer.switchRelays()).toEqual(false)
  }
  expect(bunker.opened).toEqual(1)
  expect(signer.bp.relays).toEqual(['wss://b.example.com', 'wss://a.example.com'])

  bunker.setResponse(() => ({ result: JSON.stringify(['wss://c.example.com']) }))
  expect(await signer.switchRelays()).toEqual(true)
  expect(bunker.opened).toEqual(2)
  expect(signer.bp.relays).toEqual(['wss://c.example.com'])

  await signer.close()
})

// a signer whose ping() was still unanswered when it switched relays
async function switchWithPendingPing(params: any = {}) {
  const bunker = mockBunker()
  const signer = bunker.signer({ timeout: 0, ...params })
  let id: string | undefined
  bunker.setResponse(req => {
    if (req.method === 'switch_relays') return { result: JSON.stringify(['wss://new.example.com']) }
    id = req.id
  })

  const pending = signer.ping()
  expect(await signer.switchRelays()).toEqual(true)

  const convKey = getConversationKey(clientSecretKey, bunker.bunkerPubkey)
  const [oldSub, newSub] = bunker.subs
  return {
    signer,
    pending,
    oldSub,
    newSub,
    answer: (res: Response) => encrypt(JSON.stringify({ id, ...res }), convKey),
  }
}

test('switchRelays closes the previous subscription when no request is pending', async () => {
  const bunker = mockBunker()
  const signer = bunker.signer()
  bunker.setResponse(() => ({ result: JSON.stringify(['wss://new.example.com']) }))

  expect(await signer.switchRelays()).toEqual(true)
  expect(bunker.subs.map(sub => sub.open)).toEqual([false, true])

  await signer.close()
})

test('a request pending during switchRelays can be answered on the old or on the new relays', async () => {
  for (const answeredOn of ['oldSub', 'newSub'] as const) {
    const s = await switchWithPendingPing()
    expect([s.oldSub.open, s.newSub.open]).toEqual([true, true])

    s[answeredOn].deliver(s.answer({ result: 'pong' }))
    await s.pending
    expect([s.oldSub.open, s.newSub.open]).toEqual([false, true])

    await s.signer.close()
  }
})

test('a request pending during switchRelays is rejected only once no subscription is left', async () => {
  for (const [first, last] of [
    ['oldSub', 'newSub'],
    ['newSub', 'oldSub'],
  ] as const) {
    const s = await switchWithPendingPing()
    let settled = false
    s.pending.catch(() => {}).then(() => (settled = true))

    s[first].close()
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(settled).toEqual(false)

    s[last].close()
    await expect(s.pending).rejects.toThrow(/subscription to the remote signer was closed/)
  }
})

test('close() after switchRelays closes both subscriptions', async () => {
  const s = await switchWithPendingPing()

  await s.signer.close()
  await expect(s.pending).rejects.toThrow(/signer was closed/)
  expect([s.oldSub.open, s.newSub.open]).toEqual([false, false])
})

test('an auth_url received on both subscriptions calls onauth once and keeps the request pending', async () => {
  const urls: string[] = []
  const s = await switchWithPendingPing({ onauth: (url: string) => urls.push(url), authTimeout: 0 })

  const authUrl = s.answer({ result: 'auth_url', error: 'https://auth.example.com' })
  s.oldSub.deliver(authUrl)
  s.newSub.deliver(authUrl)
  expect(urls).toEqual(['https://auth.example.com'])

  s.newSub.deliver(s.answer({ result: 'pong' }))
  await s.pending
  await s.signer.close()
})

function mockBunkerRelay(url: string) {
  const bunkerSecretKey = generateSecretKey()
  const bunkerPubkey = getPublicKey(bunkerSecretKey)
  const convKey = getConversationKey(clientSecretKey, bunkerPubkey)
  const state = { connections: 0, alive: 1, received: [] as string[] }
  const answers: { [method: string]: () => void } = {}
  let current: { conn: any; subId: string }

  const server = new Server(url)
  server.on('connection', (conn: any) => {
    const n = ++state.connections
    conn.on('message', (message: string) => {
      if (n < state.alive) return
      const [type, data] = JSON.parse(message)
      if (type === 'REQ') {
        current = { conn, subId: data }
        conn.send(JSON.stringify(['EOSE', data]))
      } else if (type === 'EVENT') {
        const { id, method } = JSON.parse(decrypt(data.content, convKey))
        state.received.push(method)
        conn.send(JSON.stringify(['OK', data.id, true, '']))
        answers[method] = () => {
          const event = finalizeEvent(
            {
              kind: NostrConnect,
              created_at: Math.floor(Date.now() / 1000),
              tags: [['p', clientPubkey]],
              content: encrypt(JSON.stringify({ id, result: method }), convKey),
            },
            bunkerSecretKey,
          )
          current.conn.send(JSON.stringify(['EVENT', current.subId, event]))
        }
        if (method !== 'slow') answers[method]()
      }
    })
  })

  return { state, answers, server, bp: { pubkey: bunkerPubkey, relays: [url], secret: null } }
}

test('requests sent on a dead connection are sent again on a new one', async () => {
  useWebSocketImplementation(MockWebSocketClient)
  const { state, answers, server, bp } = mockBunkerRelay('wss://dead.mock.bunker/')
  const signer = BunkerSigner.fromBunker(clientSecretKey, bp)

  expect(await signer.sendRequest('first', [])).toEqual('first')
  const slow = signer.sendRequest('slow', [])
  while (!answers.slow) await new Promise(resolve => setTimeout(resolve, 10))

  state.alive = 2
  const a = signer.sendRequest('a', [])
  await new Promise(resolve => setTimeout(resolve, 500))
  const b = signer.sendRequest('b', [])

  expect(await Promise.all([a, b])).toEqual(['a', 'b'])
  answers.slow()
  expect(await slow).toEqual('slow')
  expect(state.connections).toEqual(2)
  expect(state.received.sort()).toEqual(['a', 'b', 'first', 'slow'])

  await signer.close()
  server.stop()
})

test('a request is sent again only once', async () => {
  useWebSocketImplementation(MockWebSocketClient)
  const { state, server, bp } = mockBunkerRelay('wss://very-dead.mock.bunker/')
  state.alive = Infinity
  const signer = BunkerSigner.fromBunker(clientSecretKey, bp)

  await expect(signer.sendRequest('a', [])).rejects.toThrow(/publish timed out/)
  expect(state.connections).toEqual(2)

  await signer.close()
  server.stop()
})

test('a pool given by the caller is never reconnected', async () => {
  useWebSocketImplementation(MockWebSocketClient)
  const { state, server, bp } = mockBunkerRelay('wss://shared.mock.bunker/')
  state.alive = Infinity
  const pool = new SimplePool()
  const signer = BunkerSigner.fromBunker(clientSecretKey, bp, { pool })

  await expect(signer.sendRequest('a', [])).rejects.toThrow(/publish timed out/)
  expect(state.connections).toEqual(1)

  await signer.close()
  pool.destroy()
  server.stop()
})
