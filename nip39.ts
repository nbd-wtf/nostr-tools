import { NostrTypeGuard } from './nip19.ts'

var _fetch: any

try {
  _fetch = fetch
} catch {}

export function useFetchImplementation(fetchImplementation: any) {
  _fetch = fetchImplementation
}

export async function validateGithub(pubkey: string, username: string, proof: string): Promise<boolean> {
  if (!NostrTypeGuard.isNPub(pubkey)) return false
  // only a plain username and gist id, so `/` or `..` in a claim can't point the fetch at another user's gist
  if (!/^[\w-]+$/.test(username) || !/^[\da-f]+$/i.test(proof)) return false

  try {
    let res = await (await _fetch(`https://gist.github.com/${username}/${proof}/raw`)).text()
    // NIP-39 says to accept any proof that contains the npub, so a trailing newline or older text is fine
    return res.includes(pubkey)
  } catch (_) {
    return false
  }
}
