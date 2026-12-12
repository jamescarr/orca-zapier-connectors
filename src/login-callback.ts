// A loopback HTTP listener for the Zapier SDK's OAuth redirect. A non-TTY `login` prints the
// authorize URL and exits without running its own server, so the plugin plays that role: it
// catches the browser's redirect and hands the final URL back to `login --callback-url`.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'

export type LoginCallback = {
  /** The redirect URL the browser reached, rebuilt on the redirect URI's origin. */
  url: Promise<string>
  /** Answers the browser tab that is waiting, then closes the listener. */
  respond(result: { ok: boolean; message: string }): void
  close(): void
}

const TIMEOUT_MESSAGE = 'Sign-in timed out. Press Connect Zapier to try again.'

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;'
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char])
}

function listen(server: Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.off('error', reject)
      resolve()
    })
  })
}

export async function listenForLoginCallback(
  redirectUri: string,
  options: { timeoutMs: number }
): Promise<LoginCallback> {
  const redirect = new URL(redirectUri)
  const port = Number(redirect.port)
  const origin = redirect.origin

  let pending: ServerResponse | null = null
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let resolveUrl!: (url: string) => void
  let rejectUrl!: (error: Error) => void
  const url = new Promise<string>((resolve, reject) => {
    resolveUrl = resolve
    rejectUrl = reject
  })
  // A close() before anyone awaits `url` must not surface as an unhandled rejection.
  url.catch(() => undefined)

  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    const target = req.url ?? '/'
    const pathname = new URL(target, origin).pathname
    if (req.method !== 'GET' || pathname !== redirect.pathname || pending) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('Not found')
      return
    }
    pending = res
    // The sign-in finished on the browser's side: what follows is the CLI's own deadline.
    clearTimeout(timer)
    resolveUrl(origin + target)
  }

  const servers: Server[] = [createServer(handler)]
  const stop = (): void => {
    if (stopped) return
    stopped = true
    clearTimeout(timer)
    for (const server of servers) {
      server.close()
      server.closeAllConnections()
    }
  }
  const close = (): void => {
    stop()
    const error = new Error('Sign-in cancelled.')
    error.name = 'AbortError'
    rejectUrl(error)
  }

  try {
    await listen(servers[0], port, '127.0.0.1')
  } catch (error) {
    servers[0].close()
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
      throw new Error(`Port ${port} is in use. Close other Zapier sign-ins and try again.`)
    }
    throw error
  }

  timer = setTimeout(() => {
    stop()
    rejectUrl(new Error(TIMEOUT_MESSAGE))
  }, options.timeoutMs)

  // `localhost` may resolve to ::1; this second listener is best effort.
  const v6 = createServer(handler)
  v6.on('error', () => undefined)
  try {
    await listen(v6, port, '::1')
    servers.push(v6)
  } catch {
    v6.close()
  }

  return {
    url,
    respond({ ok, message }) {
      const res = pending
      pending = null
      if (!res || res.writableEnded) return close()
      const title = ok ? 'Zapier is connected to Orca' : 'Zapier sign-in failed'
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', connection: 'close' })
      // Close only once the page is flushed, or closeAllConnections() would cut it off.
      res.end(
        `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head>` +
          `<body><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>` +
          '<p>You can close this tab.</p></body></html>',
        close
      )
    },
    close
  }
}
