import { test, expect } from 'bun:test'
import fetch from 'node-fetch'

import { useFetchImplementation, validateGithub } from './nip39.ts'

test('validate github claim', async () => {
  useFetchImplementation(fetch)

  let result = await validateGithub(
    'npub1gcxzte5zlkncx26j68ez60fzkvtkm9e0vrwdcvsjakxf9mu9qewqlfnj5z',
    'vitorpamplona',
    'cf19e2d1d7f8dac6348ad37b35ec8421',
  )
  expect(result).toBe(true)
})

test('validate github claim when the proof has more than the verification text', async () => {
  const npub = 'npub12262qa4uhw7u8gdwlgmntqtv7aye8vdcmvszkqwgs0zchel6mz7s6cgrkj'
  const gists: Record<string, string> = {
    // the "github:semisol" example from NIP-39, the file ends with a newline
    'https://gist.github.com/semisol/9721ce4ee4fceb91c9711ca2a6c9a5ab/raw': `Verifying that I control the following Nostr public key: ${npub}\n`,
    'https://gist.github.com/alice/1111/raw': `my nostr key is ${npub}`,
    'https://gist.github.com/alice/2222/raw': 'Verifying that I control the following Nostr public key: ',
  }
  useFetchImplementation(async (url: string) => ({
    async text() {
      return gists[url] ?? '404: Not Found'
    },
  }))

  expect(await validateGithub(npub, 'semisol', '9721ce4ee4fceb91c9711ca2a6c9a5ab')).toBe(true)
  expect(await validateGithub(npub, 'alice', '1111')).toBe(true)
  expect(await validateGithub(npub, 'alice', '2222')).toBe(false)
  expect(await validateGithub(npub, 'bob', '1111')).toBe(false)
  expect(await validateGithub('', 'alice', '2222')).toBe(false)
  expect(
    await validateGithub(
      'npub1gcxzte5zlkncx26j68ez60fzkvtkm9e0vrwdcvsjakxf9mu9qewqlfnj5z',
      'semisol',
      '9721ce4ee4fceb91c9711ca2a6c9a5ab',
    ),
  ).toBe(false)
})

test('reject a github claim whose username or proof points at another gist', async () => {
  const npub = 'npub12262qa4uhw7u8gdwlgmntqtv7aye8vdcmvszkqwgs0zchel6mz7s6cgrkj'
  useFetchImplementation(async (url: string) => ({
    async text() {
      // fetch() resolves `..` in the path the same way
      return new URL(url).href === 'https://gist.github.com/semisol/9721ce4ee4fceb91c9711ca2a6c9a5ab/raw'
        ? `Verifying that I control the following Nostr public key: ${npub}\n`
        : '404: Not Found'
    },
  }))

  expect(await validateGithub(npub, 'semisol', '9721ce4ee4fceb91c9711ca2a6c9a5ab')).toBe(true)
  expect(await validateGithub(npub, 'alice', 'x/../../semisol/9721ce4ee4fceb91c9711ca2a6c9a5ab')).toBe(false)
  expect(await validateGithub(npub, '..', 'semisol/9721ce4ee4fceb91c9711ca2a6c9a5ab')).toBe(false)
})
