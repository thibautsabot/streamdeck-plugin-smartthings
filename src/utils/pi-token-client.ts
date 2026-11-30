/**
 * Property inspector side of the plugin bridge: asks the plugin for an access token (or for its
 * copy of the credentials) and waits for its reply. The plugin is the only process allowed to
 * refresh tokens, and the only one that keeps a trusted copy of the credentials.
 */

import {
  CredentialsRequestMessage,
  CredentialsResponseMessage,
  PanelCredentials,
  TokenRequestMessage,
  TokenResponseMessage,
} from './plugin-token'

export const TOKEN_REQUEST_TIMEOUT_MS = 10000

export class TokenRequestError extends Error {
  constructor(public readonly reason: NonNullable<TokenResponseMessage['error']> | 'timeout') {
    super(`Token request failed: ${reason}`)
  }
}

type RequestMessage = TokenRequestMessage | CredentialsRequestMessage
type ResponseMessage = TokenResponseMessage | CredentialsResponseMessage

interface Pending {
  settle: (payload: ResponseMessage) => void
  reject: (error: TokenRequestError) => void
  timer: ReturnType<typeof setTimeout>
}

export class PluginTokenClient {
  private pending = new Map<string, Pending>()
  private counter = 0

  constructor(
    private send: (message: RequestMessage) => void,
    private timeoutMs: number = TOKEN_REQUEST_TIMEOUT_MS,
  ) {}

  /**
   * Ask the plugin for a valid access token.
   * @param rejectedAccessToken token the API answered 401 for, forces a refresh
   */
  public request(rejectedAccessToken?: string): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      this.ask(
        (requestId) => ({ event: 'getToken', requestId, rejectedAccessToken }),
        (payload) => {
          const reply = payload as Partial<TokenResponseMessage>
          if (reply.accessToken) resolve(reply.accessToken)
          else reject(new TokenRequestError(reply.error ?? 'refresh_failed'))
        },
        reject,
      )
    })
  }

  /**
   * Ask the plugin for its copy of the credentials, for when Stream Deck gave the panel none.
   * Resolves with null when the plugin has none either (really signed out).
   */
  public requestCredentials(): Promise<PanelCredentials | null> {
    return new Promise<PanelCredentials | null>((resolve, reject) => {
      this.ask(
        (requestId) => ({ event: 'getCredentials', requestId }),
        (payload) => resolve((payload as Partial<CredentialsResponseMessage>).credentials ?? null),
        reject,
      )
    })
  }

  /**
   * Feed every message received from the plugin here. Returns true if it was a bridge reply.
   */
  public handleMessage(payload: Partial<ResponseMessage> | undefined): boolean {
    if (!payload || !payload.requestId) return false
    if (payload.event !== 'token' && payload.event !== 'credentials') return false

    const pending = this.pending.get(payload.requestId)
    if (!pending) return true

    clearTimeout(pending.timer)
    this.pending.delete(payload.requestId)
    pending.settle(payload as ResponseMessage)
    return true
  }

  private ask(
    build: (requestId: string) => RequestMessage,
    settle: Pending['settle'],
    reject: Pending['reject'],
  ): void {
    const requestId = `${Date.now()}-${++this.counter}`
    const timer = setTimeout(() => {
      this.pending.delete(requestId)
      reject(new TokenRequestError('timeout'))
    }, this.timeoutMs)

    this.pending.set(requestId, { settle, reject, timer })
    this.send(build(requestId))
  }
}
