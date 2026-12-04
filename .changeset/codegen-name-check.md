---
'@1c-odata/cli': minor
---

`1c-odata generate` refuses a `$metadata` whose names are not 1С identifiers, and never writes outside the target's directory (#338). Codegen put the names of the EDMX into the paths of the files it writes (`<kind>/<Name>.ts`) and into the generated TypeScript as they were: an EntityType named `Catalog_../../../x` wrote a file outside `generated/`, a quote or a brace in a property or navigation name became code compiled into your app. 1С never sends such a name, so one only comes from a `$metadata` that is not 1С's — a tampered reply over `http://`, a compromised server.

Now `generate()` checks every name and type reference of the model — types, properties, navigations, enum members, entity sets, function imports and their parameters, the namespace by its dotted parts — against a 1С identifier (letters, digits, `_`, not starting with a digit — Unicode's identifier classes, as TypeScript takes them; never `__proto__`) before emitting anything, and throws a `MetadataError` naming the offenders (the first ten) and where each stands; nothing is written. `writeFiles` refuses, before writing any file, a path that resolves outside the target's directory or holds a NUL byte, and two paths that differ by case alone (one file on macOS or Windows, which the parallel writes raced for). Every name of the УТ 11.5 and БП 3.0 snapshots passes, and their files differ by more than case.

**Migration:** none for a 1С `$metadata`. A hand-made EDMX whose names are not identifiers — an enum member `has space`, which `enums.ts` used to quote — is now refused: rename it in the EDMX.
