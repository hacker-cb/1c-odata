---
'@1c-odata/client': patch
---

A successful response whose body carries an `odata.error` envelope at its root — `entity(…).get()`, the entity `create()` / `patch()` / `put()` get back, a query's rows, a `count()`, and the reply of a write whose body is not read: `document(…).post()` / `unpost()`, `delete()`, `writeStream()`, a write function through `client.functions` — is a `ParseError` naming the envelope's code and message (`Expected an entity in the response, got an odata.error envelope (code "6"): …`, the message cut at 1000 characters). A single entity read the envelope as an entity with no fields of its type; a collection failed with `got no "value" — keys "odata.error"`, hiding the error itself; a `post()` resolved as if the document were posted. 1С answers an error with a 4xx / 5xx, which stays the `HTTPError` it was; a proxy or a balancer passing the envelope on with a `200` no longer passes as data.
