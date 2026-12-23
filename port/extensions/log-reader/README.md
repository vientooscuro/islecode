# Readable Logs

Shows `.log`, `.jsonl` and `.ndjson` files, pasted text and a terminal selection as one short line per event: time, level, logger, message and the fields that vary. JSON lines of the common libraries, OTLP export lines, logfmt and plain text with a time or a level are read; stack traces fold under their event.

- Open as Readable Log: the Explorer context menu (several files merge by time), the editor title or the command palette. Open Clipboard as Readable Log and, in the terminal menu, Open Terminal Selection as Readable Log. A tab restored after a restart offers to open its files again.
- Filter Log: `level>=warn service:api "timeout" -path:/health traceId:abc`. Terms are joined by AND; `field:value` matches a part, `field=value` the whole, `-` negates.
- Hover or Show Event for the whole event as JSON, Go to Original Line, links on stack frames.
- Group Similar Messages, Show Only This Trace or Request, Hide Similar Messages.
- Follow File adds what the file grows by and reads it again after a truncation or a rotation. Scrolling up pauses it.
- Send to Agent: the events on screen as an attachment of a chat, with repeats counted and secrets masked. It sends nothing. Copy for an Agent puts the same on the clipboard in a size you choose.

A file is read from its end, so a large one opens at once; the view holds the last 50,000 matching events and says so.
