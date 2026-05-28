# pi-hashline

Hashline — structured patching extension for [pi](https://github.com/badlogic/pi-mono) coding agent.  
Edit files by line number instead of retyping old text. **No more "string not found" errors.**

## What it does

```
Read output (auto-numbered)         Hashline edit (line anchors)
──────────────────────              ───────────────────────
¶src/foo.ts                         hashline_edit:
1|function hello() {                  path: src/foo.ts
2|  return "world";                   patch: 2:  return "你好";
3|}                                    3↑// greet function
```

- **Read interceptor**: every `read` result gets `N|content` line numbers automatically
- **hashline_edit tool**: edit by line number — replace, insert, delete, range replace
- **Stale detection**: warns when file changed since last read (FNV-1a snapshot)
- **Zero I/O overhead**: lines numbered from pi's own read output, no extra disk reads
- **Stats tracking**: success rate, error breakdown, persisted across sessions

## Patch grammar

| Operation | Syntax | Example |
|---|---|---|
| Replace line | `N:text` | `3:return "hi"` |
| Replace range | `N-M:text` | `2-5:new block` |
| Insert after | `N↑text` | `2↑import foo` |
| Insert before | `N↓text` | `1↓# header` |
| Delete line | `N!` | `4!` |
| Continuation | `+line` | `+    indented` |

Multiple operations applied **bottom-to-top** — line numbers stay stable.  
One `hashline_edit` call per file.

## Install

```bash
# Clone into pi extensions
cd your-project
git clone https://github.com/huantuoshen-prog/pi-hashline .pi/extensions/hashline

# Or copy the files manually
cp index.ts .pi/extensions/hashline/index.ts
```

Type `/reload` in pi. The extension auto-loads.

## Commands

| Command | Description |
|---|---|
| `/hashline` | Show stats — session + totals (reads, edits, success rate, stale warnings) |

## Why not omp?

[oh-my-pi](https://github.com/can1357/oh-my-pi) has a fantastic Hashline implementation with file-level content hashing. This extension is a **lightweight alternative** that stays within pi's extension system — ~700 lines of TypeScript, no Rust, no fork needed. Use this if you want the core "edit by line number" benefit without switching coding agents.

## Stats

Stats auto-persist to `.pi/hashline/stats.json`:

```
/hashline

Hashline · 12 snapshot(s) cached

This session:
  reads numbered:  47
  hashline edits:  23  (91% success)
    success:       21
    parse errors:  1
    range errors:  1
    other errors:  0
    stale warns:   2

Totals (since 2026-05-28):
  reads:  312
  edits:  156  (93% success)
  stale:  8
```

## License

MIT
