import {
    refreshEventAnnouncement,
    withCurrentAnnouncementBinding,
} from "./refresh-announcement"
import { getFunctionName, type FunctionReference } from "convex/server"
import { boardPayload, boardEvent } from "./board-example.fixture"
import { ChannelType, type Client } from "discord.js"
import { ConvexReactClient } from "convex/react"
import assert from "node:assert/strict"
import test from "node:test"

const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
test("background binding persistence and card refresh share ownership and re-read after waiting", async (t) => {
    let release!: () => void
    const hold = new Promise<void>((resolve) => {
        release = resolve
    })
    const event = boardEvent(),
        payload = boardPayload(event)
    let eventReads = 0
    t.mock.method(
        ConvexReactClient.prototype,
        "query",
        async (ref: FunctionReference<"query">) => {
            if (getFunctionName(ref) === "discordPublications:bindings")
                return [
                    {
                        key: `event:${event.id}:announcement`,
                        channelId: "new-channel",
                        messageId: "new-message",
                    },
                ]
            eventReads++
            return null // Event was deleted while this job waited.
        }
    )
    const background = withCurrentAnnouncementBinding(
        event.id,
        event.guildId,
        async (binding) => {
            assert.deepEqual(binding, {
                announcementChannelId: "new-channel",
                announcementMessageId: "new-message",
            })
            await hold
        }
    )
    const interactive = refreshEventAnnouncement(
        {} as Client,
        payload,
        event.id,
        false
    )
    await tick()
    assert.equal(eventReads, 0)
    release()
    await Promise.all([background, interactive])
    assert.equal(
        eventReads,
        1,
        "deleted events must not reach Discord even with a queued old payload"
    )
})

test("the real card publisher renders fresh declines and the fast lane never creates a replacement", async (t) => {
    const event = boardEvent({
        imageUrl: "https://example.com/image.png",
        thumbnailUrl: "https://example.com/thumb.png",
        participants: [],
        registrationEnd: "2030-01-01T18:00:00Z",
        meetingStart: "2030-01-01T19:00:00Z",
        gameStart: "2030-01-01T20:00:00Z",
        gameEnd: "2030-01-01T22:00:00Z",
        status: "registration",
    })
    const payload = boardPayload(event)
    let exists = true,
        creates = 0
    const edits: unknown[] = []
    const state = {
        id: "sync",
        eventId: event.id,
        guildId: event.guildId,
        topicMessageIds: [],
        announcementChannelId: payload.config.announcementsChannelId,
        announcementMessageId: "message",
    }
    t.mock.method(
        ConvexReactClient.prototype,
        "query",
        async (ref: FunctionReference<"query">) => {
            if (getFunctionName(ref) === "discordSync:getEventSyncContext")
                return {
                    event: {
                        ...event,
                        participants: [
                            {
                                userId: "declined-player",
                                group: null,
                                status: "not_attending",
                                updatedAt: "2026-12-01T07:00:00Z",
                            },
                        ],
                    },
                    syncState: state,
                    roster: null,
                    userDisplayNames: { "declined-player": "Latest decline" },
                }
            return {
                pingedAt: "already-pinged",
                layoutVersion: "l1-2026-10-roster-names",
                result: null,
            }
        }
    )
    t.mock.method(
        ConvexReactClient.prototype,
        "mutation",
        async (ref: FunctionReference<"mutation">) => {
            if (getFunctionName(ref) === "discordPublications:claim")
                return {
                    id: "publication",
                    fence: 1,
                    channelId: state.announcementChannelId,
                    messageId: exists ? "message" : null,
                    pending: null,
                    hash: null,
                }
            return null
        }
    )
    const message = {
        id: "message",
        author: { id: "bot" },
        attachments: new Map(),
        components: [],
        flags: { has: () => true },
        edit: async (body: unknown) => {
            edits.push(body)
        },
    }
    const channel = {
        id: state.announcementChannelId,
        type: ChannelType.GuildText,
        isTextBased: () => true,
        permissionsFor: () => ({ has: () => true }),
        messages: { fetch: async () => message },
        send: async () => {
            creates++
            return message
        },
    }
    const guild = {
        id: event.guildId,
        name: "Guild",
        channels: { fetch: async () => channel, cache: new Map() },
        members: { fetchMe: async () => ({}) },
    }
    const client = {
        user: { id: "bot" },
        guilds: { fetch: async () => guild },
    } as unknown as Client
    await refreshEventAnnouncement(client, payload, event.id, false)
    const text = JSON.stringify(
        edits.map((body) =>
            (
                body as { components: Array<{ toJSON(): unknown }> }
            ).components.map((c) => c.toJSON())
        )
    )
    assert.match(text, /Latest decline/)
    assert.match(text, /Odmítli \(1\)/)
    assert.equal(
        payload.events[0].participants.length,
        0,
        "queued snapshot was not mutated"
    )
    exists = false
    await refreshEventAnnouncement(client, payload, event.id, false)
    assert.equal(creates, 0)
    assert.equal(edits.length, 1)
})
