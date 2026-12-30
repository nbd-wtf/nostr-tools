import { afterAll, describe, test, expect } from 'bun:test'
import nodeFetch from 'node-fetch'
import { useFetchImplementation, fetchRelayInformation } from './nip11.ts'

afterAll(() => useFetchImplementation(fetch))

// TODO: replace with a mock
describe('requesting relay as for NIP11', () => {
  test('testing a relay', async () => {
    useFetchImplementation(nodeFetch)

    const info = await fetchRelayInformation('wss://nos.lol')
    expect(info.name).toEqual('nos.lol')
    expect(info.description).toContain('Generally accepts notes, except spammy ones.')
    expect(info.supported_nips).toContain(1)
    expect(info.supported_nips).toContain(11)
    expect(info.supported_nips).toContain(70)
    expect(info.software).toEqual('git+https://github.com/hoytech/strfry.git')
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
