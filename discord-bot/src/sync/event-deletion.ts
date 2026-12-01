import type { EventDiscordDeletion } from "../../../src/domain/events/deletion"
import { startConvexWorkSignal } from "../runtime/convex-work-signal"
import { WorkQueue, runWorkBatch } from "../runtime/work-queue"
import { Routes, type Client } from "discord.js"
import { convex, references } from "../convex"
import { env } from "../environment"
import { logError } from "../log"

/** Each operation is idempotent: a Discord 404 means it was already deleted. */
export async function deleteEventDiscordResources(
    snapshot: EventDiscordDeletion,
    remove: (route: `/${string}`) => Promise<unknown>
) {
    const routes = [
        ...snapshot.messages.map(({ channelId, messageId }) =>
            Routes.channelMessage(channelId, messageId)
        ),
        ...snapshot.scheduledEventIds.map((id) =>
            Routes.guildScheduledEvent(snapshot.guildId, id)
        ),
        ...snapshot.channelIds.map((id) => Routes.channel(id)),
        ...snapshot.roleIds.map((id) => Routes.guildRole(snapshot.guildId, id)),
    ]
    for (const route of routes) {
        try {
            await remove(route)
        } catch (error) {
            if (!(
                error &&
                typeof error === "object" &&
                "status" in error &&
                error.status === 404
            ))
                throw error
        }
    }
}

export function startEventDeletionWorker(
    client: Client,
    afterCleanup?: (guildId: string) => void
) {
    const work = new WorkQueue({ concurrency: 3 })
    let running = false
    let stopped = false
    const tick = async () => {
        if (running) return
        running = true
        try {
            const ids = (await convex.query(references.pendingEventDeletions, {
                secret: env.internalSecret,
            })) as string[]
            await runWorkBatch(
                work,
                ids,
                (id) => id,
                async (requestId) => {
                    if (stopped) return
                    const claimed = (await convex.mutation(
                        references.claimEventDeletion,
                        { secret: env.internalSecret, requestId }
                    )) as (EventDiscordDeletion & { leaseUntil: string }) | null
                    if (!claimed) return
                    let failure: string | undefined
                    try {
                        await deleteEventDiscordResources(claimed, (route) =>
                            client.rest.delete(route)
                        )
                    } catch (error) {
                        // Persist a bounded operational reason; never serialize headers or request bodies.
                        failure =
                            error &&
                            typeof error === "object" &&
                            "status" in error
                                ? `Discord HTTP ${String(error.status)}`
                                : "Discord cleanup failed"
                        logError(
                            "event-deletion",
                            "Discord cleanup will retry",
                            {
                                requestId,
                                error: failure,
                            }
                        )
                    }
                    await convex.mutation(references.finishEventDeletion, {
                        secret: env.internalSecret,
                        requestId,
                        leaseUntil: claimed.leaseUntil,
                        ...(failure ? { error: failure } : {}),
                    })
                    if (!failure) afterCleanup?.(claimed.guildId)
                }
            )
        } catch (error) {
            logError("event-deletion", "Unable to process deleted matches", {
                error,
            })
        } finally {
            running = false
        }
    }
    const stop = startConvexWorkSignal(
        "deletion",
        tick,
        (error) =>
            console.warn("[sync/event-deletion.ts] Worker pass failed", error),
        client
    )
    return () => {
        stopped = true
        return Promise.all([stop(), work.stop()])
    }
}
