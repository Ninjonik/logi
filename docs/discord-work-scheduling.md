# Discord work scheduling

All Discord features enter the same scheduling infrastructure, either through interaction dispatch, a feature queue, or the shared Convex/Discord I/O boundary. This is asynchronous concurrency within each JavaScript isolate, not a thread per job.

## Admission and ownership

`runtime/work-budget.ts` reserves independent execution capacity per process:

| Lane        | Slots | Work                                                      |
| ----------- | ----: | --------------------------------------------------------- |
| realtime    |     2 | Immediate announcement refreshes                          |
| interactive |     4 | Commands, components, forms, verification updates         |
| read        |     2 | Autocomplete and stats/player/status commands             |
| background  |     6 | Workers, recovery, maintenance, other I/O                 |
| control     |     2 | Claim heartbeats, renewals and completion acknowledgments |

These are work permits, not a count of physical threads or individual sockets. A job can perform a small bounded set of parallel reads. Nested raw I/O retains a reference to its permit until the actual promise settles, even if a caller times out. Awaited queued commands yield their caller's permit and local execution slot, then reacquire both before continuing. Detached snapshots acquire their own permit. Human input uses `awaitHumanInput`, retaining resource ownership while yielding execution capacity. Resumptions respect local concurrency limits.

`runtime/work-queue.ts` provides bounded local admission, FIFO ordering within a resource, and priority between independent resources. `enqueue` coalesces desired-state snapshots, retaining a follow-up when updates arrive during execution. `run` preserves every admitted command's completion or error; commands are never merged. Waiting/paused capacity defaults to 1,024 per queue; the shared budget allows 2,048 waiters. Saturation rejects commands explicitly. Durable work remains in Convex for retry when it has not been claimed. League gateway intake retains its separate 100-message cap and logs rejected admission; gateway events are not a durable queue.

The initial Discord interaction callback bypasses work admission so acknowledgment is not stuck behind background work. The acknowledgment guard starts before interaction admission. Discord's own rate limits still apply. Stale autocomplete is discarded before execution. Pure parsing, cached subscription updates and diagnostic gateway events do not need execution slots; effects they trigger do.

## Coverage ledger

| Entrypoint / feature                                                  | Admission and ordering                                                                                                |
| --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Every registered command, autocomplete, button, select and modal      | Central interaction dispatcher; interactive/read reservations; existing permission checks                             |
| Prepared forms and late-signup forms                                  | Human waits yield execution slots; resource ownership retained                                                        |
| Verified Steam callback                                               | Interactive queue (2), per guild/user; watchers closed during shutdown                                                |
| Announcement cards, event provisioning/effects, guild sync, calendars | Local queues 2/2/2/1; realtime card reservation; event/guild keys; latest-state coalescing                            |
| Managed message publication across features                           | Shared guild/publication-key ownership; existing durable publication leases, fencing and revision checks              |
| Scheduled dispatch                                                    | Three independent admitted claim consumers; per-event sync handoff and existing heartbeat/acknowledgment              |
| Manual reminders and roster changes                                   | Queues (3 each), per event; request deduplication and fenced claims                                                   |
| Meeting attendance                                                    | Queue (3), per roster; voice reads retain their five-request bound                                                    |
| Membership workflow recovery                                          | Three admitted claim consumers; durable operations and receipts preserved                                             |
| Membership effect repair                                              | Three admitted claim consumers; thread ownership shared with live effects; checks reloaded inside ownership           |
| Web membership submissions                                            | Queue (3), guild/draft key; existing claims and receipt handling                                                      |
| Application state cache                                               | Subscription cache only; downstream effects admitted separately                                                       |
| Member add/update/remove and reconciliation/invalidation              | Gateway queue (3), guild/member keys; existing epochs and managed-role fencing                                        |
| Managed roles                                                         | Queue (3), bounded rotating guild batch and existing guild fencing                                                    |
| Public panels                                                         | Guild queue (2), panel queue (2); current revision checks; combined-panel reads/assets bounded to 3                   |
| League refresh and message create/update/delete/bulk-delete           | Guild queue (2), ingestion queue (3), per-message ordering; explicit intake cap                                       |
| Seeding automatic and manual refresh                                  | Shared guild queue (2); both entrypoints share ownership                                                              |
| Report delivery and recovery                                          | Guild/report recovery queues (3 each); shared per-report ownership with interactions                                  |
| Match recaps                                                          | Recovery queue (3); shared per-event ownership with event sync                                                        |
| Event deletion                                                        | Queue (3), per request; claim after admission; ordered cleanup                                                        |
| Team request notifications                                            | Three admitted consumers, one notification claim at a time; delivery receipts and renewals preserved                  |
| Request lease expiry recovery                                         | Nonoverlapping owned interval; shared Convex I/O budget                                                               |
| Command registration                                                  | Queue (2), per guild; bounded startup fan-out                                                                         |
| Platform monitoring                                                   | Single queued pass; nonoverlapping poll                                                                               |
| Application emoji provisioning                                        | Single queued pass; shared provisioning cache/coalescing                                                              |
| Announcement migration                                                | Single queued pass; sync requests enter normal event lanes                                                            |
| Fallback worker                                                       | Separate worker isolate/budget; maintenance queue (1), scheduled batch queue (3), existing batch heartbeat            |
| All Convex query/mutation/action calls                                | Shared proxy; control calls have independent reserved capacity                                                        |
| All Discord REST requests                                             | Shared request adapter except initial interaction callbacks; SDK rate limits and uncertain-create safeguards retained |
| Temporary squad voice channel reads                                   | Bounded fan-out (4) inside admitted event work                                                                        |

A worker isolate has its own JavaScript heap and budget. Cross-process safety comes from Convex transactions, claim tokens, publication fencing, revisions and idempotent receipts, not from local queue locks. Local publication/report/recap/thread ownership coordinates callers in the main process. Do not remove the durable guards when introducing a queue.

## Shutdown, recovery and testing

Shutdown closes gateway intake and human collectors, stops subscriptions, timers and feature queues, cancels pending admission, and drains started operations and retained I/O before destroying clients. Running operations are not abandoned merely because a warning deadline passes. The existing 120-second process shutdown deadline is an unsuccessful forced exit; durable recovery remains responsible for interrupted work.

Tests in `runtime/work-budget.test.ts`, `runtime/work-queue.test.ts` and the feature suites cover reserved capacity, saturated nested handoffs, command FIFO, snapshot coalescing, cancellation before claims, human waits, local-slot reacquisition, and timed-out callers retaining actual I/O capacity. Backend notification tests verify bounded claims and invalid limits. Run the full repository suite and typecheck for cross-cutting changes. Real Discord rate-limit behavior and multi-process interruption recovery also require deployment observation; unit tests do not establish a zero-race guarantee.

This infrastructure changes internal delivery scheduling. Dashboard and authenticated `/api/v1` business operations, permissions and contracts remain shared and unchanged. Worker claims, heartbeats and gateway delivery have no dashboard-equivalent public API lifecycle; they remain authenticated internal bot operations. The optional notification claim limit retains the previous default for existing callers.
