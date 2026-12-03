---
'@1c-odata/client': patch
---

A successful response whose body carries an `odata.error` envelope at its root — `entity(…).get()`, the entity `create()` / `patch()` / `put()` get back, a query's rows — is a `ParseError` naming the envelope's code and message (`Expected an entity in the response, got an odata.error envelope (code "6"): …`). A single entity read the envelope as an entity with no fields of its type; a collection failed with `got no "value" — keys "odata.error"`, hiding the error itself. 1С answers an error with a 4xx / 5xx, which stays the `HTTPError` it was; a proxy or a balancer passing the envelope on with a `200` no longer passes as data.
