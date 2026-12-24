import { NostrEvent } from './core.ts'
import { AddressPointer, EventPointer, ProfilePointer, decode } from './nip19.ts'

export type Block =
  | {
      type: 'text'
      text: string
      start: number
      end: number
    }
  | {
      type: 'reference'
      pointer: ProfilePointer | AddressPointer | EventPointer
      start: number
      end: number
    }
  | {
      type: 'url'
      url: string
      start: number
      end: number
    }
  | {
      type: 'relay'
      url: string
      start: number
      end: number
    }
  | {
      type: 'image'
      url: string
      start: number
      end: number
    }
  | {
      type: 'video'
      url: string
      start: number
      end: number
    }
  | {
      type: 'audio'
      url: string
      start: number
      end: number
    }
  | {
      type: 'emoji'
      shortcode: string
      url: string
      start: number
      end: number
    }
  | {
      type: 'hashtag'
      value: string
      start: number
      end: number
    }

const noCharacter = /\W/m
const MAX_HASHTAG_LENGTH = 42

// URLs go until the next whitespace, but trailing dots, commas and one other punctuation character are excluded,
// except a ")" that closes a "(" inside the URL, like in https://en.wikipedia.org/wiki/Bitcoin_(disambiguation)
function urlEnd(content: string, from: number): number {
  const ws = content.slice(from).search(/\s/)
  const end = ws === -1 ? content.length : from + ws

  // walk back from the end instead of using a regex, which would take cubic time on long runs of dots or commas
  let urlEnd = end
  while (urlEnd > from && (content[urlEnd - 1] === '.' || content[urlEnd - 1] === ',')) urlEnd--
  if (urlEnd > from && /[^\w\/]/.test(content[urlEnd - 1])) {
    urlEnd--
    while (urlEnd > from && (content[urlEnd - 1] === '.' || content[urlEnd - 1] === ',')) urlEnd--
  }

  const paren = content.slice(urlEnd, end).indexOf(')')
  if (paren !== -1) {
    const url = content.slice(from, urlEnd)
    if (url.split('(').length > url.split(')').length) return urlEnd + paren + 1
  }
  return urlEnd
}

export function* parse(content: string | NostrEvent): Iterable<Block> {
  let emojis: { type: 'emoji'; shortcode: string; url: string }[] = []
  if (typeof content !== 'string') {
    for (let i = 0; i < content.tags.length; i++) {
      const tag = content.tags[i]
      if (tag[0] === 'emoji' && tag.length >= 3) {
        emojis.push({ type: 'emoji', shortcode: tag[1], url: tag[2] })
      }
    }
    content = content.content
  }

  const max = content.length
  let prevIndex = 0
  let index = 0
  mainloop: while (index < max) {
    const u = content.indexOf(':', index)
    const h = content.indexOf('#', index)
    if (u === -1 && h === -1) {
      // reached end
      break mainloop
    }

    if (u === -1 || (h >= 0 && h < u)) {
      // parse hashtag
      if (h === 0 || content[h - 1].match(noCharacter)) {
        // look one character past the limit so we can tell a tag that ends there from a longer word
        const m = content.slice(h + 1, h + 1 + MAX_HASHTAG_LENGTH).match(noCharacter)
        const end = m ? h + 1 + m.index! : max
        const length = end - h - 1

        // a lone "#" or a word longer than the limit is not a hashtag
        if (length > 0 && length < MAX_HASHTAG_LENGTH) {
          if (prevIndex !== h) {
            yield { type: 'text', text: content.slice(prevIndex, h), start: prevIndex, end: h }
          }
          yield { type: 'hashtag', value: content.slice(h + 1, end), start: h, end }
          index = end
          prevIndex = index
          continue mainloop
        }
      }

      // ignore this, it is nothing
      index = h + 1
      continue mainloop
    }

    // otherwise parse things that have an ":"
    if (content.slice(u - 5, u) === 'nostr') {
      const m = content.slice(u + 60).match(noCharacter)
      const end = m ? u + 60 + m.index! : max
      try {
        let pointer: ProfilePointer | AddressPointer | EventPointer
        let { data, type } = decode(content.slice(u + 1, end))

        switch (type) {
          case 'npub':
            pointer = { pubkey: data } as ProfilePointer
            break
          case 'note':
            pointer = { id: data } as EventPointer
            break
          case 'nsec':
            // ignore this, treat it as not a valid uri
            index = end + 1
            continue
          default:
            pointer = data as any
        }

        if (prevIndex !== u - 5) {
          yield { type: 'text', text: content.slice(prevIndex, u - 5), start: prevIndex, end: u - 5 }
        }
        yield { type: 'reference', pointer, start: u - 5, end }
        index = end
        prevIndex = index
        continue mainloop
      } catch (_err) {
        // ignore this, not a valid nostr uri
        index = u + 1
        continue mainloop
      }
    } else if (content.slice(u - 5, u) === 'https' || content.slice(u - 4, u) === 'http') {
      const end = urlEnd(content, u + 4)
      const prefixLen = content[u - 1] === 's' ? 5 : 4
      try {
        let url = new URL(content.slice(u - prefixLen, end))
        if (url.hostname.indexOf('.') === -1) {
          throw new Error('invalid url')
        }

        if (prevIndex !== u - prefixLen) {
          yield {
            type: 'text',
            text: content.slice(prevIndex, u - prefixLen),
            start: prevIndex,
            end: u - prefixLen,
          }
        }

        if (/\.(png|jpe?g|gif|webp|heic|svg)$/i.test(url.pathname)) {
          yield { type: 'image', url: url.toString(), start: u - prefixLen, end }
          index = end
          prevIndex = index
          continue mainloop
        }
        if (/\.(mp4|avi|webm|mkv|mov)$/i.test(url.pathname)) {
          yield { type: 'video', url: url.toString(), start: u - prefixLen, end }
          index = end
          prevIndex = index
          continue mainloop
        }
        if (/\.(mp3|aac|ogg|opus|wav|flac)$/i.test(url.pathname)) {
          yield { type: 'audio', url: url.toString(), start: u - prefixLen, end }
          index = end
          prevIndex = index
          continue mainloop
        }

        yield { type: 'url', url: url.toString(), start: u - prefixLen, end }
        index = end
        prevIndex = index
        continue mainloop
      } catch (_err) {
        // ignore this, not a valid url
        index = end + 1
        continue mainloop
      }
    } else if (content.slice(u - 3, u) === 'wss' || /(?:^|\W)ws$/.test(content.slice(Math.max(0, u - 3), u))) {
      // "ws" must not be the end of a word: "news:" or "views:" are not relay urls
      const end = urlEnd(content, u + 4)
      const prefixLen = content.slice(u - 3, u) === 'wss' ? 3 : 2
      try {
        let url = new URL(content.slice(u - prefixLen, end))
        if (url.hostname.indexOf('.') === -1) {
          throw new Error('invalid ws url')
        }

        if (prevIndex !== u - prefixLen) {
          yield {
            type: 'text',
            text: content.slice(prevIndex, u - prefixLen),
            start: prevIndex,
            end: u - prefixLen,
          }
        }
        yield { type: 'relay', url: url.toString(), start: u - prefixLen, end }
        index = end
        prevIndex = index
        continue mainloop
      } catch (_err) {
        // ignore this, not a valid url
        index = end + 1
        continue mainloop
      }
    } else {
      // try to parse an emoji shortcode
      for (let e = 0; e < emojis.length; e++) {
        const emoji = emojis[e]
        if (
          content[u + emoji.shortcode.length + 1] === ':' &&
          content.slice(u + 1, u + emoji.shortcode.length + 1) === emoji.shortcode
        ) {
          // found an emoji
          if (prevIndex !== u) {
            yield { type: 'text', text: content.slice(prevIndex, u), start: prevIndex, end: u }
          }
          yield { ...emoji, start: u, end: u + emoji.shortcode.length + 2 }
          index = u + emoji.shortcode.length + 2
          prevIndex = index
          continue mainloop
        }
      }

      // ignore this, it is nothing
      index = u + 1
      continue mainloop
    }
  }

  if (prevIndex !== max) {
    yield { type: 'text', text: content.slice(prevIndex), start: prevIndex, end: max }
  }
}
