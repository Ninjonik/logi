import { buildPublishedRosterImageAttachment } from "./roster-image"
import { applicationFactionEmoji } from "../runtime/faction-emoji"
import { shouldKeepRegistrationMessage } from "../sync/rules"
import type { EventSyncContext, SyncPayload } from "../types"
import { KeyedOwnership } from "../runtime/keyed-ownership"
import { publishManagedMessage } from "../sync/publication"
import { syncAnnouncement } from "./announcement-sync"
import { makeFunctionReference } from "convex/server"
import { ChannelType, type Client } from "discord.js"
import { convex, references } from "../convex"
import { env } from "../environment"

const ownership = new KeyedOwnership()

/** Both background sync and interaction refreshes own this same message key.
 * Read after acquiring ownership: queued work must never render its old snapshot.
 * Publication leases/fences remain authoritative across processes.
 */
export function refreshEventAnnouncement(
    client: Client,
    payload: SyncPayload,
    eventId: string,
    allowCreate = true
) {
    return ownership.run(eventId, async () => {
        const context = (await convex.query(references.getEventSyncContext, {
            secret: env.internalSecret,
            eventId: eventId as never,
        })) as EventSyncContext | null
        if (!context || context.event.guildId !== payload.config.guildId)
            return undefined
        const { event, roster, syncState: state } = context
        const channelId =
            event.announcementChannelId ?? payload.config.announcementsChannelId
        const infoChannel =
            event.eventInfoChannelId ?? payload.config.eventInfoChannelId
        const visible = shouldKeepRegistrationMessage({
            kind: event.kind,
            status: event.status,
            registrationStart: event.registrationStart,
            splitChannels:
                event.kind === "match" &&
                Boolean(channelId && infoChannel && channelId !== infoChannel),
        })
        if (!visible) {
            await publishManagedMessage(client, {
                guildId: event.guildId,
                key: `event:${event.id}:announcement`,
                revision: Math.max(
                    Date.parse(event.updatedAt),
                    Date.parse(payload.config.updatedAt)
                ),
                channelId: null,
                legacyChannelId: state?.announcementChannelId ?? channelId,
                legacyMessageId: state?.announcementMessageId,
                message: {},
            })
            return undefined
        }
        if (!channelId) return undefined
        const guild = await client.guilds.fetch(event.guildId)
        const channel = await guild.channels.fetch(channelId)
        if (
            !channel ||
            (channel.type !== ChannelType.GuildText &&
                channel.type !== ChannelType.GuildAnnouncement)
        )
            throw new Error(
                "Announcement channel is unavailable or not a text channel"
            )
        const fresh: SyncPayload = {
            ...payload,
            events: [event],
            rosters: roster ? [roster] : [],
            syncStates: state ? [state] : [],
            userDisplayNames: context.userDisplayNames,
        }
        const rosterImage =
            event.kind === "match" && roster?.published && roster.updatedAt
                ? await buildPublishedRosterImageAttachment(event, roster)
                : undefined
        return syncAnnouncement({
            client,
            guild,
            payload: fresh,
            event,
            roster: roster ?? undefined,
            state: state ?? undefined,
            channel,
            forumChannelId: state?.forumChannelId,
            rosterChannelId: null,
            rosterImage,
            allowCreate,
            factionEmoji: await applicationFactionEmoji(client),
        })
    })
}

/** Persist outer sync fields without restoring an announcement binding superseded
 * by the independent card lane. A missing row retains legacy migration behavior.
 */
export function withCurrentAnnouncementBinding<T>(
    eventId: string,
    guildId: string,
    write: (
        binding:
            | { announcementChannelId?: string; announcementMessageId?: string }
            | undefined
    ) => Promise<T>
) {
    return ownership.run(eventId, async () => {
        const rows = (await convex.query(
            makeFunctionReference<"query">("discordPublications:bindings"),
            {
                secret: env.internalSecret,
                guildId,
                prefix: `event:${eventId}:announcement`,
            }
        )) as Array<{
            key: string
            channelId: string | null
            messageId: string | null
        }>
        const row = rows.find(
            (row) => row.key === `event:${eventId}:announcement`
        )
        return write(
            row
                ? {
                      announcementChannelId: row.channelId ?? undefined,
                      announcementMessageId: row.messageId ?? undefined,
                  }
                : undefined
        )
    })
}
