---
'@1c-odata/client': minor
---

An entity a reference of composite type brings is read with its type's schema (#302). 1С declares such a reference as two `Edm.String` properties, `<P>` and `<P>_Type`, with no navigation, and expands it through a type — `query(…).expand('Договор/Document_ДоговорНайма/Заявление')` — sending the entity under `Договор_Expanded` (a key kept as 1С sends it) whatever type the reference holds: the type segment steers only what is expanded inside (measured on a live base). That entity is now read with the schema of the type the row names in `Договор_Type` — `Edm.Int64` and `Edm.DateTime` converted, a ValueStorage grouped, its own navigations and tabular parts read with theirs; before, it was read schema-less. With no `Договор_Type` in the row, an empty one or one the index does not hold, it reads schema-less, as before.

On the wire, with a `MetadataIndex`: a non-empty `$select` that leaves `Договор_Type` out gets it added when the `$expand` goes through `Договор` (the row keeps it — a declared field); a storage selected through the reference goes by its halves (`Договор/Document_X/Файл` → `…/Файл_Base64Data`, `…/Файл_Type`); and such a read asks `minimalmetadata`, since a type the EDMX does not list may bring a storage whose `_Type` `nometadata` withholds.
