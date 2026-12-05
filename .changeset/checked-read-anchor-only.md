---
'@1c-odata/client': patch
---

**A checked read by pages no longer reads past a page of its anchor alone** ([#376](https://github.com/hacker-cb/1c-odata/issues/376)). With `consistency: 'checked'`, a page that brought only its anchor (the last row read) while the window held more rows was followed by a page asked without an anchor — a page whose boundary no row checked, so a row removed before the cursor and another written past it between those two requests skipped a row with the counts in balance. Such a page now ends the read, and a server answering pages shorter than asked fails it with `ConsistencyError` (`reason: 'rows'`): the guarantee — every row that existed through the read handed out exactly once — holds. 1С answers the rows asked for, so a read of it is unchanged.
