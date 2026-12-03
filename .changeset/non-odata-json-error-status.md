---
'@1c-odata/client': minor
---

An error response whose JSON carries no `odata.error` keeps its status and is retried by it (#307). A `503` from a balancer or proxy with a JSON body of its own — `application/json` `{"message":"Service Unavailable"}`, `application/problem+json` — became a `ParseError` "Response missing odata.error wrapper (status 503)": the status was lost from the error's type, and retry, which repeats only an `HTTPError` with a `retryableStatuses` status or a `NetworkError`, never repeated it — in the client and in the `$metadata` download (`fetchMetadataXml`, `fetchMetadataIndex`, `createDynamicClient`, `1c-odata fetch`, the MCP server's schema load) alike.

Now any HTTP ≥ 400 body that claims JSON but holds no `odata.error` envelope — an object without it, `null`, an array, or JSON that does not parse — is an `HTTPError` with `errorFormat: 'none'`, as an HTML error page has been: the real `status` and `statusText`, no `code` / `odata`, the body in `rawBody` and its start in the message, and no category subclass (a `401` without the envelope is no `PermissionError`). An error response is never a `ParseError` any more; that stays for a malformed body where data was expected. The message of a `5xx` without the envelope now points at a balancer, a proxy or the web server in front of 1С rather than at the request URL.

Migration: code catching `ParseError` to detect such an error response catches `HTTPError` and reads `status` (`errorFormat === 'none'` tells it carried no OData envelope).
