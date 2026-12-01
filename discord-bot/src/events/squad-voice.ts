/**
 * The temporary squad voice channels of a match (board L1-144, L1-146): from
 * the meeting start, one voice channel per non-empty roster squad ("F1 ·
 * Pěchota") inside the match's own category ("Čety · VLK vs ROG"). The
 * category goes right below the configured squad-voice category and copies
 * its permissions; when it cannot be created the channels go into the
 * configured category itself. Everything is removed when the match concludes.
 */

import {
    ChannelType,
    type CategoryChannel,
    type Guild,
    type GuildBasedChannel,
    type OverwriteResolvable,
} from "discord.js"
import { mapConcurrent } from "../runtime/work-queue"

import { ResourceCreateRejected } from "../../../src/application/discord-publications/create-event-resource"
import {
    provisionEventResource,
    boundEventResources,
} from "../runtime/event-resource"
import { missingDiscordResource } from "../runtime/discord-resource"
import type { EventRecord, Roster } from "../types"
import { logWarn } from "../log"

export type SquadVoiceNames = {
    /** "Čety · VLK vs ROG". */
    category: string
    /** "F1 · Pěchota". */
    squad(squad: { name: string; group?: string | null }): string
}

async function fetchChannels(guild: Guild, ids: readonly string[]) {
    const channels = await mapConcurrent(ids, 4, (id) =>
        guild.channels
            .fetch(id)
            .then((channel) => channel ?? null)
            .catch(missingDiscordResource(10003))
    )
    return channels.filter((channel): channel is GuildBasedChannel =>
        Boolean(channel)
    )
}

/** The configured category's permission overwrites, for the match category. */
function overwritesOf(anchor: CategoryChannel | null) {
    if (!anchor) return undefined
    return anchor.permissionOverwrites.cache.map(
        (overwrite): OverwriteResolvable => ({
            id: overwrite.id,
            type: overwrite.type,
            allow: overwrite.allow.bitfield,
            deny: overwrite.deny.bitfield,
        })
    )
}

/**
 * Creates the missing squad channels (and the match category) once the
 * meeting has started, or removes them all once the match concluded. Returns
 * the IDs to store: the category and the voice channels.
 */
export async function syncSquadVoiceChannels(input: {
    guild: Guild
    event: EventRecord
    roster: Roster | undefined
    /** The server's default squad-voice category. */
    defaultCategoryId: string | undefined
    existingIds: string[]
    names: SquadVoiceNames
    now?: number
}): Promise<string[]> {
    const { guild, event, roster, existingIds, names } = input
    if (event.status === "concluded") {
        const receipts = await boundEventResources(guild.id, event.id)
        const knownIds = [
            ...new Set([
                ...existingIds,
                ...receipts
                    .filter(
                        (row) =>
                            row.key.startsWith("voice-") &&
                            row.state === "bound" &&
                            row.resourceId
                    )
                    .map((row) => row.resourceId!),
            ]),
        ]
        const channels = await fetchChannels(guild, knownIds)
        const remove = (channel: GuildBasedChannel) =>
            channel
                .delete(`Event concluded: ${event.name}`)
                .catch(missingDiscordResource(10003))
        // The voice channels first, so none is left loose without its category.
        for (const channel of channels.filter(
            (channel) => channel.type !== ChannelType.GuildCategory
        ))
            await remove(channel)
        for (const channel of channels.filter(
            (channel) => channel.type === ChannelType.GuildCategory
        ))
            await remove(channel)
        return []
    }

    const anchorId = event.squadVoiceCategoryId ?? input.defaultCategoryId
    const meetingStart = new Date(event.meetingStart).getTime()
    if (
        !event.createSquadVoiceChannels ||
        !anchorId ||
        !Number.isFinite(meetingStart) ||
        (input.now ?? Date.now()) < meetingStart ||
        !roster
    ) {
        return existingIds
    }

    const existing = await fetchChannels(guild, existingIds)
    const existingNames = new Set(existing.map((channel) => channel.name))
    const missing = roster.squads.filter(
        (squad) =>
            squad.players.length > 0 &&
            (roster.localPlayerIds === undefined ||
                squad.players.some(
                    (player) =>
                        player.id && roster.localPlayerIds?.includes(player.id)
                )) &&
            !existingNames.has(names.squad(squad)) &&
            !existingNames.has(squad.name)
    )
    if (missing.length === 0) return existingIds

    const ids = [...existingIds]
    let parentId = existing.find(
        (channel) => channel.type === ChannelType.GuildCategory
    )?.id
    if (!parentId) {
        const fetched = await guild.channels
            .fetch(anchorId)
            .catch(missingDiscordResource(10003))
        const anchor =
            fetched?.type === ChannelType.GuildCategory ? fetched : null
        const category = await provisionEventResource({
            guildId: guild.id,
            eventId: event.id,
            key: "voice-category",
            find: async (id) => {
                const found = await guild.channels
                    .fetch(id, { force: true })
                    .catch(missingDiscordResource(10003))
                if (found && found.type !== ChannelType.GuildCategory)
                    throw new Error("Invalid recovered squad category")
                return found
            },
            create: () =>
                guild.channels.create({
                    name: names.category,
                    type: ChannelType.GuildCategory,
                    permissionOverwrites: overwritesOf(anchor),
                    ...(anchor ? { position: anchor.rawPosition + 1 } : {}),
                    reason: `Squad voice channels for ${event.name}`,
                }),
        }).catch((error: unknown) => {
            if (!(error instanceof ResourceCreateRejected)) throw error
            logWarn(
                "event-sync",
                "Match squad category could not be created; using the configured category",
                {
                    eventId: event.id,
                    guildId: guild.id,
                    error:
                        error instanceof Error ? error.message : String(error),
                }
            )
            return null
        })
        if (category) ids.push(category.id)
        parentId = category?.id ?? anchorId
    }

    for (const squad of missing) {
        const channel = await provisionEventResource({
            guildId: guild.id,
            eventId: event.id,
            key: `voice-squad:${squad.name}`,
            find: async (id) => {
                const found = await guild.channels
                    .fetch(id, { force: true })
                    .catch(missingDiscordResource(10003))
                if (
                    found &&
                    (found.type !== ChannelType.GuildVoice ||
                        found.parentId !== parentId)
                )
                    throw new Error("Invalid recovered squad channel")
                return found
            },
            create: () =>
                guild.channels.create({
                    name: names.squad(squad),
                    type: ChannelType.GuildVoice,
                    parent: parentId,
                    reason: `Squad voice channel for ${event.name}`,
                }),
        })
        ids.push(channel.id)
    }
    return ids
}
