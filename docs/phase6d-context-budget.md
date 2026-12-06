# Phase 6D — Context budget & memory precedence

## Budget layers (unchanged in phase 6D)

`computeLayerBudget(TURN_CONTEXT_TOKEN_TARGET)` in
`src/services/chat/contextBuilder.ts` splits the target as:

| Layer | Share |
| --- | --- |
| conversation | 60% of (target − answer reserve) |
| evidence | 25% of (target − answer reserve) |
| project | 15% of (target − answer reserve) |
| reservedForAnswer | 25% of target |

`layerBudget`, `layerUsage`, and `layerTruncations` are returned on
every `BuildContextResult`. `overBudget = tokenEstimate >
TURN_CONTEXT_TOKEN_TARGET`.

## Latest turn precedence

The current `userMsg` is in `requiredMsgs` and is never dropped. When
`isCorrectionIntent(currentUserText)` is true, phase 6D adds:

- A high-priority system note (priority 5) before memory that restates
  the precedence rule mechanically.
- A demotion of the memory block to priority 999 so it drops before the
  latest user instruction under tight budget.

`buildMemoryBlock` already contains the same rule as a prompt-level
instruction; the mechanical signal guarantees precedence when the budget
is the limiting factor.

## Table evidence preservation

History pairs are processed newest-first. Phase 6D adds a pre-scan
(`findForcedTablePairIds`) that identifies history pairs whose assistant
message contains a markdown table with ≥2 keyword overlap with the
current question. These pairs get:

- A generous per-pair budget (full pair if possible, otherwise a
  guaranteed 120-token floor).
- Assistant truncation via `truncateKeepingTable`, which preserves the
  markdown table header (`| col | col |` + separator) even when the
  surrounding prose is cut.

This closes the failure mode where a table at the start of a long chat
is evicted by newer distractors, so `berapa biaya lingkungan` still sees
`| Kategori | Biaya |` and the original numbers.

## Scope, edit/delete, invalidation

- `selectNotes` filters by `scope` + `sessionId` before ranking; user
  scope is global, session scope is filtered.
- `memoryCache.invalidateUser(userId)` clears the per-user cache; called
  by `memory.service.ts` on upsert/delete. TTL 60 s backstop.
- Two users never share notes; a session-scoped note from one session is
  invisible to another (verified in tests).

## Untrusted labels & citations

- `<attachment id='...' trust='untrusted'>` is preserved through
  `buildAttachmentBlock`.
- `extraSystemMessages` (retrieval citations, `<grounded>`) are in
  `requiredMsgs` — never truncated by layer pruning.
- `truncateKeepingTable` only applies to history, not to required
  evidence.

## Session lama

No public contract changed. `ContextSession.summary`,
`ContextUser.savedNotes`, `ContextUser.memoryNotes`,
`ContextUser.sessionId`, `input.project`, `input.attachmentIds`,
`input.replyRef`, and `input.extraSystemMessages` behave as before. The
new fields (`isCorrectionIntent`-based demotion and table preservation)
are additive.