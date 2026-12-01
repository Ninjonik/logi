import { fetchRosterImageAttachment } from "../sync/roster-image-attachment"
import { buildRosterImageUrl, getRosterImageVersion } from "../utils"
import type { EventRecord, Roster } from "../types"
import { env } from "../environment"

export class RosterImageError extends Error {
    constructor(readonly cause: unknown) {
        super("Unable to load the published roster image")
        this.name = "RosterImageError"
    }
}

export async function buildPublishedRosterImageAttachment(
    event: EventRecord,
    roster: Roster
) {
    const publicUrl = new URL(
        buildRosterImageUrl(
            event.id,
            getRosterImageVersion(event, roster.updatedAt)
        )
    )
    const internalOrigin = new URL(env.internalAppSiteUrl)
    const imageUrl = new URL(
        `${publicUrl.pathname}${publicUrl.search}`,
        internalOrigin
    )
    try {
        return await fetchRosterImageAttachment(imageUrl, event.name)
    } catch (error) {
        throw new RosterImageError(error)
    }
}
