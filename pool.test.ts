import { afterEach, beforeEach, expect, test } from 'bun:test'

import { SimplePool, useWebSocketImplementation } from './pool.ts'
import { finalizeEvent, generateSecretKey, getPublicKey, type Event } from './pure.ts'
import { MockRelay, MockWebSocketClient } from './test-helpers.ts'
import { hexToBytes } from '@noble/hashes/utils.js'

useWebSocketImplementation(MockWebSocketClient)

let pool: SimplePool
let mockRelays: MockRelay[]
let relayURLs: string[]

beforeEach(() => {
  pool = new SimplePool()
  mockRelays = Array.from({ length: 10 }, () => new MockRelay())
  relayURLs = mockRelays.map(mr => mr.url)
})

afterEach(() => {
  pool.close(relayURLs)
})

test('removing duplicates when subscribing', async () => {
  let priv = generateSecretKey()
  let pub = getPublicKey(priv)
  let received: Event[] = []
  let event = finalizeEvent(
    {
      created_at: Math.round(Date.now() / 1000),
      content: 'test',
      kind: 22345,
      tags: [],
    },
    priv,
  )

  pool.subscribeMany(
    relayURLs,
    { authors: [pub] },
    {
      onevent(event: Event) {
        // this should be called only once even though we're listening
        // to multiple relays because the events will be caught and
        // deduplicated efficiently (without even being parsed)
        received.push(event)
      },
    },
  )

  await Promise.any(pool.publish(relayURLs, event))
  await new Promise(resolve => setTimeout(resolve, 200)) // wait for the new published event to be received

  expect(received).toHaveLength(1)
  expect(received[0]).toEqual(event)
})

test('same with double subs', async () => {
  let priv = generateSecretKey()
  let pub = getPublicKey(priv)

  pool.subscribeMany(
    relayURLs,
    { authors: [pub] },
    {
      onevent(event) {
        received.push(event)
      },
    },
  )
  pool.subscribeMany(
    relayURLs,
    { authors: [pub] },
    {
      onevent(event) {
        received.push(event)
      },
    },
  )

  let received: Event[] = []

  let event = finalizeEvent(
    {
      created_at: Math.round(Date.now() / 1000),
      content: 'test2',
      kind: 22346,
      tags: [],
    },
    priv,
  )

  await Promise.any(pool.publish(relayURLs, event))
  await new Promise(resolve => setTimeout(resolve, 200)) // wait for the new published event to be received

  expect(received).toHaveLength(2)
})

test('subscribe many map', async () => {
  let priv = hexToBytes('8ea002840d413ccdd5be98df5dd89d799eaa566355ede83ca0bbdbb4b145e0d3')
  let pub = getPublicKey(priv)

  let received: Event[] = []
  let event1 = finalizeEvent(
    {
      created_at: Math.round(Date.now() / 1000),
      content: 'test1',
      kind: 20001,
      tags: [],
    },
    priv,
  )
  let event2 = finalizeEvent(
    {
      created_at: Math.round(Date.now() / 1000),
      content: 'test2',
      kind: 20002,
      tags: [['t', 'biloba']],
    },
    priv,
  )
  let event3 = finalizeEvent(
    {
      created_at: Math.round(Date.now() / 1000),
      content: 'test3',
      kind: 20003,
      tags: [['t', 'biloba']],
    },
    priv,
  )

  const [relayA, relayB, relayC] = relayURLs

  pool.subscribeMap(
    [
      { url: relayA, filter: { authors: [pub], kinds: [20001] } },
      { url: relayB, filter: { authors: [pub], kinds: [20002] } },
      { url: relayC, filter: { kinds: [20003], '#t': ['biloba'] } },
    ],
    {
      onevent(event: Event) {
        received.push(event)
      },
    },
  )

  // publish the first
  await Promise.all(pool.publish([relayA, relayB], event1))
  await new Promise(resolve => setTimeout(resolve, 100))

  expect(received).toHaveLength(1)
  expect(received[0]).toEqual(event1)

  // publish the second
  await pool.publish([relayB], event2)[0]
  await new Promise(resolve => setTimeout(resolve, 100))

  expect(received).toHaveLength(2)
  expect(received[1]).toEqual(event2)

  // publish a events that shouldn't match our filters
  await Promise.all([
    ...pool.publish([relayA, relayB], event3),
    ...pool.publish([relayA, relayB, relayC], event1),
    pool.publish([relayA, relayB, relayC], event2),
  ])
  await new Promise(resolve => setTimeout(resolve, 100))

  expect(received).toHaveLength(2)

  // publsih the third
  await pool.publish([relayC], event3)[0]
  await new Promise(resolve => setTimeout(resolve, 100))

  expect(received).toHaveLength(3)
  expect(received[2]).toEqual(event3)
})

test('query a bunch of events and cancel on eose', async () => {
  let events = new Set<string>()

  await new Promise<void>(resolve => {
    pool.subscribeManyEose(
      relayURLs,
      { kinds: [0, 1, 2, 3, 4, 5, 6], limit: 40 },
      {
        onevent(event) {
          events.add(event.id)
        },
        onclose: resolve as any,
      },
    )
  })

  expect(events.size).toBeGreaterThan(50)
})

test('querySync()', async () => {
  let authors = mockRelays.flatMap(mr => mr.authors)

  let events = await pool.querySync(relayURLs, {
    authors: authors,
    kinds: [1],
    limit: 2,
  })

  const uniqueEventCount = new Set(events.map(evt => evt.id)).size

  // the actual received number will be greater than 2, but there will be no duplicates
  expect(events.length).toBeGreaterThan(2)
  expect(events).toHaveLength(uniqueEventCount)
})

test('get()', async () => {
  let ids = mockRelays.flatMap(mr => mr.ids)

  let event = await pool.get(relayURLs, {
    ids: [ids[0]],
  })

  expect(event).not.toBeNull()
  expect(event).toHaveProperty('id', ids[0])
})

test('ping-pong timeout in pool', async () => {
  const mockRelay = mockRelays[0]
  pool = new SimplePool({ enablePing: true })
  const relay = await pool.ensureRelay(mockRelay.url)
  relay.pingTimeout = 50
  relay.pingFrequency = 50

  let closed = false
  const closedPromise = new Promise<void>(resolve => {
    relay.onclose = () => {
      closed = true
      resolve()
    }
  })

  expect(relay.connected).toBeTrue()

  // wait for the first ping to succeed
  await new Promise(resolve => setTimeout(resolve, 75))
  expect(closed).toBeFalse()

  // now make it unresponsive
  mockRelay.unresponsive = true

  // wait for the second ping to fail
  await closedPromise

  expect(relay.connected).toBeFalse()
  expect(closed).toBeTrue()
})

test('reconnect on disconnect in pool', async () => {
  const mockRelay = mockRelays[0]
  pool = new SimplePool({ enableReconnect: true })
  const relay = await pool.ensureRelay(mockRelay.url)
  relay.resubscribeBackoff = [50, 100]

  let closes = 0
  relay.onclose = () => {
    closes++
  }

  expect(relay.connected).toBeTrue()

  // drop the live socket, which schedules a reconnect (but must not fire onclose)
  ;(relay as any).ws?.close()

  // wait for the connection to drop
  await new Promise<void>((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error('relay never disconnected')), 2000)
    const interval = setInterval(() => {
      if (!relay.connected) {
        clearTimeout(deadline)
        clearInterval(interval)
        resolve()
      }
    }, 10)
  })
  expect(relay.connected).toBeFalse()
  // a transient drop that is going to reconnect must NOT fire onclose
  expect(closes).toBe(0)

  // wait for reconnect (the mock relay server is still running)
  await new Promise<void>((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error('relay never reconnected')), 2000)
    const interval = setInterval(() => {
      if (relay.connected) {
        clearTimeout(deadline)
        clearInterval(interval)
        resolve()
      }
    }, 10)
  })

  expect(relay.connected).toBeTrue()
  expect(closes).toBe(0)
})

test('reconnect with filter update in pool', async () => {
  const mockRelay = mockRelays[0]
  pool = new SimplePool({
    enableReconnect: true,
  })
  const relay = await pool.ensureRelay(mockRelay.url)
  relay.resubscribeBackoff = [50, 100]

  let closes = 0
  relay.onclose = () => {
    closes++
  }

  expect(relay.connected).toBeTrue()

  const sub = relay.subscribe([{ kinds: [1], since: 0 }], { onevent: () => {} })
  expect(sub.filters[0].since).toBe(0)

  // wait for events to arrive so lastEmitted gets set (used to bump `since` on reconnect)
  await new Promise(resolve => setTimeout(resolve, 50))
  expect(closes).toBe(0)

  // capture the filters we send on reconnect
  const sentReqs: string[] = []
  const originalSend = relay.send.bind(relay)
  relay.send = async (message: string) => {
    if (message.startsWith('["REQ"')) sentReqs.push(message)
    return originalSend(message)
  }

  // drop the live socket, which schedules a reconnect (but must not fire onclose)
  ;(relay as any).ws?.close()

  // wait for the connection to drop
  await new Promise<void>((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error('relay never disconnected')), 2000)
    const interval = setInterval(() => {
      if (!relay.connected) {
        clearTimeout(deadline)
        clearInterval(interval)
        resolve()
      }
    }, 10)
  })
  expect(relay.connected).toBeFalse()
  // a transient drop that is going to reconnect must NOT fire onclose
  expect(closes).toBe(0)

  // wait for reconnect (the mock relay server is still running)
  await new Promise<void>((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error('relay never reconnected')), 2000)
    const interval = setInterval(() => {
      if (relay.connected) {
        clearTimeout(deadline)
        clearInterval(interval)
        resolve()
      }
    }, 10)
  })

  expect(relay.connected).toBeTrue()
  expect(closes).toBe(0)

  // the reconnect REQ carries the updated cursor...
  const reconnectFilters = JSON.parse(sentReqs[sentReqs.length - 1]).slice(2)
  expect(reconnectFilters[0].since).toBeGreaterThan(1)

  // ...but the original value is restored locally so backdated live events aren't filtered out
  expect(sub.filters[0].since).toBe(0)
})

test('track relays when publishing', async () => {
  let event1 = finalizeEvent(
    {
      kind: 1,
      created_at: Math.floor(Date.now() / 1000),
      tags: [],
      content: 'hello',
    },
    generateSecretKey(),
  )
  let event2 = finalizeEvent(
    {
      kind: 1,
      created_at: Math.floor(Date.now() / 1000),
      tags: [],
      content: 'hello',
    },
    generateSecretKey(),
  )

  pool.trackRelays = true
  await Promise.all(pool.publish(relayURLs, event1))
  expect(pool.seenOn.get(event1.id)).toBeDefined()
  expect(Array.from(pool.seenOn.get(event1.id)!).map(r => r.url)).toEqual(expect.arrayContaining(relayURLs))

  pool.trackRelays = false
  await Promise.all(pool.publish(relayURLs, event2))
  expect(pool.seenOn.get(event2.id)).toBeUndefined()
})

test('publish() rejects (does not resolve) when a relay is unreachable', async () => {
  // ensureRelay()'s failure was previously swallowed and turned into a
  // *resolved* string ("connection failure: ..."), so callers using the
  // documented `Promise.any(pool.publish(...))` pattern (or any other
  // fulfilled-vs-rejected check) would see success even when every relay
  // was unreachable. It must reject like the pool's other early failure
  // paths (duplicate url, allowConnectingToRelay) already do.
  let event = finalizeEvent(
    {
      kind: 1,
      created_at: Math.floor(Date.now() / 1000),
      tags: [],
      content: 'hello',
    },
    generateSecretKey(),
  )

  const unreachable = 'wss://nobody-is-listening.invalid.mock/nothing'
  const [settled] = await Promise.allSettled(pool.publish([unreachable], event))

  expect(settled.status).toBe('rejected')
  if (settled.status === 'rejected') {
    expect(String(settled.reason)).toContain('connection failure')
  }
})

test('oninvalidevent is called through the pool for invalid events', async done => {
  const mockRelay = mockRelays[0]
  const relay = await pool.ensureRelay(mockRelay.url)

  const sub = relay.prepareSubscription([{ kinds: [1] }], {
    oninvalidevent(event) {
      expect((event as any).kind).toBe('1')
      sub.close()
      done()
    },
  })

  const sk = generateSecretKey()
  const wrongFieldTypeEvent = [
    finalizeEvent({ kind: 1, content: 'hello', created_at: Math.floor(Date.now() / 1000), tags: [] }, sk),
  ].map(v => {
    ;(v as any).kind = '1'
    return v
  })[0]

  relay._onmessage({ data: JSON.stringify(['EVENT', sub.id, wrongFieldTypeEvent]) } as MessageEvent)
})

test('a forged copy from one relay does not hide the genuine event from another', async () => {
  const sk = generateSecretKey()
  const genuine = finalizeEvent(
    { kind: 1, content: 'genuine', created_at: Math.floor(Date.now() / 1000), tags: [] },
    sk,
  )
  const forged = { ...genuine, content: 'forged' }

  const received: Event[] = []
  const invalid: unknown[] = []
  pool.subscribeMany(
    relayURLs.slice(0, 2),
    { authors: [getPublicKey(sk)] },
    {
      id: 'forged',
      onevent: event => received.push(event),
      oninvalidevent: event => invalid.push(event),
    },
  )
  await new Promise(resolve => setTimeout(resolve, 50))

  const [liar, honest] = await Promise.all(relayURLs.slice(0, 2).map(url => pool.ensureRelay(url)))
  liar._onmessage({ data: JSON.stringify(['EVENT', 'forged', forged]) } as MessageEvent)
  honest._onmessage({ data: JSON.stringify(['EVENT', 'forged', genuine]) } as MessageEvent)
  liar._onmessage({ data: JSON.stringify(['EVENT', 'forged', genuine]) } as MessageEvent)

  expect(invalid.filter(event => (event as Event).content === 'forged')).toHaveLength(1)
  expect(received).toEqual([genuine])
})

test("a reconnect moves only that relay's own filters", async () => {
  pool = new SimplePool({ enableReconnect: true })
  const filter = { kinds: [1], since: 0 }
  pool.subscribeMany(relayURLs.slice(0, 2), filter, { onevent: () => {} })
  await new Promise(resolve => setTimeout(resolve, 50))

  const [flaky, steady] = await Promise.all(relayURLs.slice(0, 2).map(url => pool.ensureRelay(url)))
  const [flakySub] = flaky.openSubs.values()
  const [steadySub] = steady.openSubs.values()

  // nothing has been written yet, so the filters are still shared
  expect(flakySub.filters[0]).toBe(filter)
  expect(steadySub.filters[0]).toBe(filter)

  // capture the filters the reconnecting relay sends
  const sentReqs: string[] = []
  const originalSend = flaky.send.bind(flaky)
  flaky.send = async (message: string) => {
    if (message.startsWith('["REQ"')) sentReqs.push(message)
    return originalSend(message)
  }

  flaky.resubscribeBackoff = [50]
  ;(flaky as any).ws?.close()

  let dropped = false
  await new Promise<void>((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error('relay never reconnected')), 2000)
    const interval = setInterval(() => {
      if (!flaky.connected) dropped = true
      if (dropped && flaky.connected) {
        clearTimeout(deadline)
        clearInterval(interval)
        resolve()
      }
    }, 10)
  })

  // the reconnecting relay now has a private copy with the updated cursor sent...
  const reconnectFilters = JSON.parse(sentReqs[sentReqs.length - 1]).slice(2)
  expect(reconnectFilters[0].since).toBeGreaterThan(0)

  // ...but the original `since` is restored locally, and everyone else is untouched
  expect(flakySub.filters[0]).not.toBe(filter)
  expect(flakySub.filters[0].since).toBe(0)
  expect(steadySub.filters[0]).toBe(filter)
  expect(steadySub.filters[0].since).toBe(0)
  expect(filter.since).toBe(0)
})

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

test('aborting closes every subscription given the signal, on every relay', async () => {
  const urls = relayURLs.slice(0, 3)
  const abort = new AbortController()
  let ownHandlerCalled = false
  abort.signal.onabort = () => (ownHandlerCalled = true)

  const closes: { url: string; reason: string }[][] = []
  for (const kind of [1, 2]) {
    pool.subscribe(urls, { kinds: [kind] }, { onevent() {}, onclose: c => closes.push(c), abort: abort.signal })
  }
  await wait(50)
  const relays = await Promise.all(urls.map(url => pool.ensureRelay(url)))
  expect(relays.map(relay => relay.openSubs.size)).toEqual([2, 2, 2])

  abort.abort('enough')
  expect(relays.map(relay => relay.openSubs.size)).toEqual([0, 0, 0])
  expect(closes).toEqual(Array(2).fill(urls.map(url => ({ url, reason: 'enough' }))))
  expect(ownHandlerCalled).toBeTrue()
})

test('aborting while connecting closes the sockets', async () => {
  const urls = relayURLs.slice(0, 3)
  const abort = new AbortController()
  let closes: { url: string; reason: string }[] = []
  pool.subscribe(urls, { kinds: [1] }, { onevent() {}, onclose: c => (closes = c), abort: abort.signal })
  const sockets = urls.map(url => (pool as any).relays.get(url).ws)
  expect(sockets.map(ws => ws.readyState)).toEqual(Array(3).fill(MockWebSocketClient.CONNECTING))

  abort.abort('enough')
  await wait(50)
  expect(closes).toEqual(urls.map(url => ({ url, reason: 'enough' })))
  expect(sockets.map(ws => ws.readyState)).toEqual(Array(3).fill(MockWebSocketClient.CLOSED))
  expect((pool as any).relays.size).toBe(0)
})

test('aborting while connecting leaves the connection to the others waiting for it', async () => {
  const urls = relayURLs.slice(0, 3)
  const abort = new AbortController()
  let abortedCloses = 0
  let otherCloses = 0
  pool.subscribe(urls, { kinds: [1] }, { onevent() {}, onclose: () => abortedCloses++, abort: abort.signal })
  abort.abort()
  pool.subscribe(urls, { kinds: [2] }, { onevent() {}, onclose: () => otherCloses++ })
  await wait(50)

  expect(abortedCloses).toBe(1)
  expect(otherCloses).toBe(0)
  const relays = urls.map(url => (pool as any).relays.get(url))
  expect(relays.map(relay => [...relay.openSubs.values()].map(sub => sub.filters))).toEqual(
    Array(3).fill([[{ kinds: [2] }]]),
  )
})

test('a signal that is already aborted opens nothing', async () => {
  const [connected, unknown] = relayURLs
  const relay = await pool.ensureRelay(connected)
  const sent: string[] = []
  relay.send = async message => void sent.push(message)

  let closes: { url: string; reason: string }[] = []
  pool.subscribe(
    [connected, unknown],
    { kinds: [1] },
    { onevent() {}, onclose: c => (closes = c), abort: AbortSignal.abort('enough') },
  )
  let directReason = ''
  relay.subscribe([{ kinds: [1] }], { onclose: r => (directReason = r), abort: AbortSignal.abort('enough') })
  expect(directReason).toBe('')
  await wait(50)

  expect(closes.map(c => c.reason)).toEqual(['enough', 'enough'])
  expect(directReason).toBe('enough')
  expect(sent).toEqual([])
  expect(relay.openSubs.size).toBe(0)
  expect((pool as any).relays.has(unknown)).toBeFalse()
})

test('subscribeEose() waits for an auth that takes longer than maxWait', async () => {
  const mockRelay = mockRelays[0]
  mockRelay.authRequired = true
  const sk = generateSecretKey()

  const calls: string[] = []
  await new Promise<void>(resolve => {
    pool.subscribeEose(
      [mockRelay.url],
      { kinds: [1] },
      {
        maxWait: 50,
        onauth: async evt => {
          await wait(150)
          calls.push('signed')
          return finalizeEvent(evt, sk)
        },
        onevent: () => calls.push('onevent'),
        onclose: () => {
          calls.push('onclose')
          resolve()
        },
      },
    )
  })

  expect(calls[0]).toBe('signed')
  expect(calls).toContain('onevent')
  expect(calls.at(-1)).toBe('onclose')
})
