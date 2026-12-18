import { describe, test, expect } from 'bun:test'
import { Server } from 'mock-socket'
import { NegentropySync, NegentropyStorageVector, Negentropy } from './nip77.ts'
import { NostrEvent } from './core.ts'
import { AbstractRelay } from './abstract-relay.ts'
import { finalizeEvent, generateSecretKey, verifyEvent } from './pure.ts'
import { matchFilters, type Filter } from './filter.ts'
import { MockWebSocketClient } from './test-helpers.ts'
import { utf8Encoder } from './utils.ts'
import { bytesToHex } from '@noble/hashes/utils.js'
import { sha256 } from '@noble/hashes/sha2.js'

// a relay that answers NEG-OPEN/NEG-MSG with the responder side of the protocol and REQ with its stored events
function startNegentropyRelay(url: string, events: NostrEvent[]): Server {
  const server = new Server(url, { mock: false })
  server.on('connection', (socket: any) => {
    const negs: { [subId: string]: Negentropy } = {}
    const reply = (subId: string, neg: Negentropy, msg: string) => {
      socket.send(JSON.stringify(['NEG-MSG', subId, neg.respond(msg)]))
    }

    socket.on('message', (message: string) => {
      const data = JSON.parse(message)
      switch (data[0]) {
        case 'NEG-OPEN': {
          const [, subId, filter, initMsg] = data
          const storage = new NegentropyStorageVector()
          for (const evt of events) {
            if (matchFilters([filter], evt)) storage.insert(evt.created_at, evt.id)
          }
          storage.seal()
          negs[subId] = new Negentropy(storage)
          reply(subId, negs[subId], initMsg)
          break
        }
        case 'NEG-MSG': {
          const [, subId, msg] = data
          if (negs[subId]) reply(subId, negs[subId], msg)
          break
        }
        case 'NEG-CLOSE': {
          delete negs[data[1]]
          break
        }
        case 'REQ': {
          const [, subId, ...filters] = data as [string, string, ...Filter[]]
          for (const evt of events) {
            if (matchFilters(filters, evt)) socket.send(JSON.stringify(['EVENT', subId, evt]))
          }
          socket.send(JSON.stringify(['EOSE', subId]))
          break
        }
      }
    })
  })
  return server
}

function reconcileInMemory(
  clientItems: { timestamp: number; id: string }[],
  serverItems: { timestamp: number; id: string }[],
  frameSizeLimit?: number,
): { have: string[]; need: string[]; rounds: number } {
  const build = (items: { timestamp: number; id: string }[]) => {
    const storage = new NegentropyStorageVector()
    for (const item of items) storage.insert(item.timestamp, item.id)
    storage.seal()
    return new Negentropy(storage, frameSizeLimit)
  }
  const client = build(clientItems)
  const server = build(serverItems)

  const have: string[] = []
  const need: string[] = []
  let rounds = 0
  let msg: string | null = client.initiate()
  while (msg !== null) {
    rounds++
    const response = server.respond(msg)
    msg = client.reconcile(
      response,
      id => have.push(id),
      id => need.push(id),
    )
  }
  return { have: have.sort(), need: need.sort(), rounds }
}

function makeItems(n: number, seed: number): { timestamp: number; id: string }[] {
  const items: { timestamp: number; id: string }[] = []
  for (let i = 0; i < n; i++) {
    items.push({ timestamp: 1700000000 + i, id: bytesToHex(sha256(utf8Encoder.encode(`${seed}:${i}`))) })
  }
  return items
}

describe('Negentropy', () => {
  test('reconciles two sets, one side acting as the responder', () => {
    const shared = makeItems(100, 1)
    const onlyClient = makeItems(7, 2)
    const onlyServer = makeItems(40, 3)

    const result = reconcileInMemory([...shared, ...onlyClient], [...shared, ...onlyServer])

    expect(result.have).toEqual(onlyClient.map(item => item.id).sort())
    expect(result.need).toEqual(onlyServer.map(item => item.id).sort())
  })

  test('reconciles when messages hit the frame size limit', () => {
    const shared = makeItems(2000, 1)
    const onlyClient = makeItems(500, 2)
    const onlyServer = makeItems(1500, 3)

    const result = reconcileInMemory([...shared, ...onlyClient], [...shared, ...onlyServer], 4096)

    expect(result.rounds).toBeGreaterThan(2)
    expect(result.have).toEqual(onlyClient.map(item => item.id).sort())
    expect(result.need).toEqual(onlyServer.map(item => item.id).sort())
  })

  test('fingerprints the remaining range from the last bound written when the frame is full', () => {
    const makeStorage = (tag: string, offset: number) => {
      const storage = new NegentropyStorageVector()
      for (let i = 0; i < 150; i++) {
        storage.insert(1700000000 + 2 * i + offset, bytesToHex(sha256(utf8Encoder.encode(`${tag}:${i}`))))
      }
      storage.seal()
      return storage
    }
    const client = new Negentropy(makeStorage('client', 0), 4096)
    const server = new Negentropy(makeStorage('server', 1), 4096)

    const reply = server.respond(client.initiate())

    // Reproduced with hoytech/negentropy@fe0bb8ad4d636776e2e16c4f2369c4eae47f1b34:
    // run FRAMESIZELIMIT=4096 test/cpp/harness for each side with the items above, then "seal".
    // Pass the client's "initiate" output to the server. Its last 19 bytes encode the infinity bound,
    // fingerprint mode and the fingerprint of server items [114, 150).
    expect(reply.slice(-38)).toBe('000001e7a90e8e84ac9c3d5743cc567989f7b3')
  })

  test('reconcile without callbacks or a prior initiate still terminates', () => {
    const storage = new NegentropyStorageVector()
    storage.seal()
    expect(new Negentropy(storage).reconcile('61')).toBeNull()
  })

  test('only the responder replies with its version when the requested version is unsupported', () => {
    const storage = new NegentropyStorageVector()
    storage.seal()
    const neg = new Negentropy(storage)
    expect(neg.respond('62')).toBe('61')
    expect(() => neg.reconcile('62')).toThrow('unsupported negentropy protocol version requested: 2')
  })

  test('reconcile() with callbacks acts as the initiator without initiate()', () => {
    const build = (items: { timestamp: number; id: string }[]) => {
      const storage = new NegentropyStorageVector()
      for (const item of items) storage.insert(item.timestamp, item.id)
      storage.seal()
      return new Negentropy(storage)
    }
    const shared = makeItems(5, 1)
    const onlyClient = makeItems(2, 2)
    const onlyServer = makeItems(3, 3)

    // the opening message comes from another instance, as when it was prepared and stored earlier
    const opening = build([...shared, ...onlyClient]).initiate()
    const client = build([...shared, ...onlyClient])
    const server = build([...shared, ...onlyServer])

    const have: string[] = []
    const need: string[] = []
    const next = client.reconcile(
      server.respond(opening),
      id => have.push(id),
      id => need.push(id),
    )

    expect(next).toBeNull()
    expect(have.sort()).toEqual(onlyClient.map(item => item.id).sort())
    expect(need.sort()).toEqual(onlyServer.map(item => item.id).sort())
  })

  test('the responder answers a sync with nothing to send', () => {
    const items = makeItems(10, 1)
    const result = reconcileInMemory(items, items)
    expect(result).toEqual({ have: [], need: [], rounds: 1 })
  })
})

describe('NegentropySync', () => {
  test('syncs events with a relay', async () => {
    const url = 'wss://negentropy.mock.relay/sync'
    const sk = generateSecretKey()
    const now = Math.floor(Date.now() / 1000)
    const relayEvents: NostrEvent[] = []
    for (let i = 0; i < 60; i++) {
      relayEvents.push(
        finalizeEvent({ kind: 30617 + (i % 2), created_at: now - i * 60, tags: [['d', `repo-${i}`]], content: '' }, sk),
      )
    }
    // an event outside the filter, which the sync must not report
    relayEvents.push(finalizeEvent({ kind: 1, created_at: now, tags: [], content: 'not a repo' }, sk))
    const server = startNegentropyRelay(url, relayEvents)

    const relay = new AbstractRelay(url, { verifyEvent, websocketImplementation: MockWebSocketClient })
    try {
      await relay.connect()

      const storage = new NegentropyStorageVector()
      storage.seal()
      const filter = {
        authors: [relayEvents[0].pubkey],
        kinds: [30617, 30618],
      }

      let ids1: string[] = []
      const done1 = Promise.withResolvers<void>()
      const sync1 = new NegentropySync(relay, storage, filter, {
        onneed: (id: string) => {
          ids1.push(id)
        },
        onclose: err => {
          expect(err).toBeUndefined()
          done1.resolve()
        },
      })

      await sync1.start()
      await done1.promise

      expect(ids1.length).toBe(60)

      sync1.close()

      // fetch events
      const events1: NostrEvent[] = []
      const fetched = Promise.withResolvers()
      const sub = relay.subscribe([{ ids: ids1 }], {
        onevent(evt) {
          events1.push(evt)
        },
        oneose() {
          sub.close()
          fetched.resolve()
        },
      })
      await fetched.promise
      expect(events1.map(evt => evt.id).sort()).toEqual(ids1.sort())

      // Second sync with local events
      await relay.connect()

      const storage2 = new NegentropyStorageVector()
      for (const evt of events1) {
        storage2.insert(evt.created_at, evt.id)
      }
      storage2.seal()

      let ids2: string[] = []
      let done2 = Promise.withResolvers()
      const sync2 = new NegentropySync(relay, storage2, filter, {
        onneed: (id: string) => {
          ids2.push(id)
        },
        onclose: err => {
          expect(err).toBeUndefined()
          done2.resolve()
        },
      })

      await sync2.start()
      await done2.promise

      expect(ids2.length).toBe(0)

      sync2.close()

      // third sync with 4 events removed
      const storage3 = new NegentropyStorageVector()

      const removedEvents = [ids1[0], ids1[17], ids1[30], ids1[59]]
      for (const evt of events1) {
        if (!removedEvents.includes(evt.id)) {
          storage3.insert(evt.created_at, evt.id)
        }
      }
      storage3.seal()

      let ids3: string[] = []
      const done3 = Promise.withResolvers()
      const sync3 = new NegentropySync(relay, storage3, filter, {
        onneed: (id: string) => {
          ids3.push(id)
        },
        onclose: err => {
          expect(err).toBeUndefined()
          done3.resolve()
        },
      })

      await sync3.start()
      await done3.promise

      expect(ids3.sort()).toEqual(removedEvents.sort())

      sync3.close()
    } finally {
      relay.close()
      server.stop()
    }
  })

  test('NEG-ERR passes the reason to onclose', async () => {
    const url = 'wss://negentropy.mock.relay/neg-err'
    const server = new Server(url, { mock: false })
    server.on('connection', (socket: any) => {
      socket.on('message', (message: string) => {
        const data = JSON.parse(message)
        if (data[0] === 'NEG-OPEN') {
          socket.send(JSON.stringify(['NEG-ERR', data[1], 'blocked: negentropy is disabled']))
        }
      })
    })

    const relay = new AbstractRelay(url, { verifyEvent, websocketImplementation: MockWebSocketClient })
    try {
      await relay.connect()

      const storage = new NegentropyStorageVector()
      storage.seal()
      const filter = { kinds: [1] }

      let reason: string | undefined
      const done = Promise.withResolvers<void>()
      const sync = new NegentropySync(relay, storage, filter, {
        onclose: err => {
          reason = err
          done.resolve()
        },
      })

      await sync.start()
      await done.promise

      expect(reason).toBe('blocked: negentropy is disabled')
    } finally {
      relay.close()
      server.stop()
    }
  })
})
