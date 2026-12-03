/**
 * Mask `user:password@` userinfo in any URL-like substring. 1С uses Basic auth,
 * so credentials can surface inside error messages / stack traces that quote the
 * request URL. Apply to every string shown to a human or returned to an LLM.
 */
export function redactSecrets(text: string): string {
  // Match up to the LAST `@` before a `/` or whitespace so a password that
  // itself contains `@` is still fully masked.
  return text.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/\s]+@/g, '$1***@')
}

/** Redacted message for any thrown value. */
export function errorText(err: unknown): string {
  return redactSecrets(err instanceof Error ? err.message : String(err))
}

/**
 * Remove any `user:password@` userinfo from a URL, returning a clean base URL.
 * Defense in depth for a `config.json` that was hand-edited or migrated with
 * credentials in the URL — keeps them out of memory, requests, and tool output.
 *
 * Nothing else is dropped: a query or fragment — an empty `?` or `#` included,
 * which a parsed `URL` loses — is kept as written, so the service-root check
 * after it refuses `http://u:p@host/…#x` as it refuses `http://host/…#x` (#320).
 */
export function stripUrlUserinfo(url: string): string {
  try {
    const parsed = new URL(url)
    if (parsed.username === '' && parsed.password === '') return url
    // With userinfo parsed, the authority held no raw `?` / `#` (either would
    // have ended it), so the first one in the string opens the query or fragment.
    const tail = /[?#][\s\S]*$/.exec(url)?.[0] ?? ''
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}${tail}`
  } catch {
    return url
  }
}
