/* global WebSocket */

import { verifyEvent } from './pure.ts'
import { AbstractSimplePool, type AbstractPoolConstructorOptions } from './abstract-pool.ts'

var _WebSocket: typeof WebSocket

try {
  _WebSocket = WebSocket
} catch {}

export function useWebSocketImplementation(websocketImplementation: any) {
  _WebSocket = websocketImplementation
}

export class SimplePool extends AbstractSimplePool {
  constructor(
    options?: Pick<AbstractPoolConstructorOptions, 'enablePing' | 'enableReconnect' | 'pingFrequency' | 'pingTimeout'>,
  ) {
    super({ verifyEvent, websocketImplementation: _WebSocket, maxWaitForConnection: 3000, ...options })
  }
}

export * from './abstract-pool.ts'
