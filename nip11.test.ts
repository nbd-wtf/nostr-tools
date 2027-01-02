import { afterAll, describe, test, expect } from 'bun:test'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import nodeFetch from 'node-fetch'
import { useFetchImplementation, fetchRelayInformation } from './nip11.ts'

afterAll(() => useFetchImplementation(fetch))

describe('requesting relay as for NIP11', () => {
  test('testing a relay', async () => {
    useFetchImplementation(nodeFetch)

    const http = createServer((_, res) => res.end(JSON.stringify({ name: 'local relay', supported_nips: [1, 11] })))
    await new Promise<void>(resolve => http.listen(0, 'localhost', resolve))

    const info = await fetchRelayInformation(`ws://localhost:${(http.address() as AddressInfo).port}`)
    http.close()

    expect(info.name).toEqual('local relay')
    expect(info.supported_nips).toEqual([1, 11])
  })
})

test('uses the fetch implementation it was given', async () => {
  const requests: any[] = []
  useFetchImplementation(async (url: string, init: any) => {
    requests.push([url, init.headers])
    return { json: async () => ({ name: 'stub relay' }) }
  })

  const info = await fetchRelayInformation('wss://relay.example.com')

  expect(info.name).toEqual('stub relay')
  expect(requests).toEqual([['https://relay.example.com', { Accept: 'application/nostr+json' }]])
})
