---
'@1c-odata/client': minor
---

**`ClientOptions.fetch` — the network of one client, and tests with no global mock** ([#360](https://github.com/hacker-cb/1c-odata/issues/360)). A client sends its requests with the `fetch` you give it — `(url: string, init: RequestInit) => Promise<Response>` — and with `globalThis.fetch`, read at each request as before, where you give none. A proxy, a corporate CA, a client certificate or connection limits can now differ per client, through an undici dispatcher:

```ts
import { ProxyAgent } from 'undici' // an undici whose major matches Node's own
const dispatcher = new ProxyAgent({ uri: 'http://proxy.corp:3128', requestTls: { ca } })
const client = new ODataV3Client({
  ...clientOptionsFromConnection(conn),
  fetch: (url, init) => fetch(url, { ...init, dispatcher } as RequestInit),
})
```

The function gets the request's `signal` in `init` and must honour it for the timeout and aborts to work; what it throws is a `NetworkError` (retried where the policy allows it). The process-wide env vars of README "Network configuration" keep working for a client without one. Anything but a function is an `InvalidArgumentError` (`argument: 'opts.fetch'`) when the client is created. The transport takes the same `fetch` in its options (`TransportOptions.fetch`, `/internal`).

**The `Authorization` header is no longer visible on the client.** It lived in `client.opts.auth.header` (and in the options object kept beside it) — enumerable fields, so `console.log(client)`, `util.inspect` or a logger serializing the client printed the credentials. It now sits in a private class field: no inspect, `JSON.stringify` or key listing of the client shows it. The header still travels in the `headers` of every `RequestEvent` handed to your hooks — a hook that logs `req.headers` logs it; mask it there. Migration: nothing reads `client.opts` outside the library (it was `@internal`); code that did reads `auth` there no more — keep your own `BasicAuth(...)` value instead.

**The credentials sent are scrubbed out of the errors.** A server or a proxy that echoes the request in its error page no longer puts your credentials into `HTTPError.message`, `.rawBody`, `.odata`, `.statusText` or a `NetworkError`'s message. What is scrubbed is read off the `Authorization` header as it was sent (after `beforeRequest`): the header value whole, the credentials after the scheme and, for `Basic`, what they decode to — `user:password`, and the password alone where it is at least 4 characters long (a shorter one would replace ordinary text all over the message). Each becomes `[redacted]`, as written and as a JSON (`\/`) or HTML (`&amp;` …) body spells it; the body is scrubbed before it is parsed and the envelope's code and message again after (XML entities, JSON escapes). The user name alone stays. An error's `cause` — the platform's own error — is passed on as it is.

**A `signal` that is no `AbortSignal` is refused before the timeout starts** ([#356](https://github.com/hacker-cb/1c-odata/issues/356)). A string or a plain object in `RequestOptions.signal` reached `AbortSignal.any` after the timer had started: the call failed with a `TypeError` and the timer held the process until the timeout fired. Now it is an `InvalidArgumentError` (`argument: 'signal'`) before any timer or request; `ClientOptions.signal` is checked when the client is created (`argument: 'opts.signal'`).
