import { DurableDelivery } from "./durable-delivery"
import assert from "node:assert/strict"
import test from "node:test"

import {
    boardConfig,
    boardEvent,
    boardPayload,
} from "../events/board-example.fixture"
import { DiscordSyncService, interactiveFlushDelay } from "./sync-service"
import type { EventSyncContext, EventSyncIndex } from "../types"
import type { GuildRuntimeData } from "./guild-cache"
import { ConvexReactClient } from "convex/react"
import type { Client } from "discord.js"

test("interactive sync flushes immediately when the bot is idle", () => {
    assert.equal(
        interactiveFlushDelay({
            isFlushing: false,
            hasScheduledFlush: false,
        }),
        0
    )
})

test("interactive sync briefly coalesces clicks during pending or active work", () => {
    assert.equal(
        interactiveFlushDelay({
            isFlushing: false,
            hasScheduledFlush: true,
        }),
        250
    )
    assert.equal(
        interactiveFlushDelay({
            isFlushing: true,
            hasScheduledFlush: false,
        }),
        250
    )
})

// Exercise actual flush scheduling without live Discord/Convex operations.
function flushHarness() {
    const service = new DiscordSyncService({} as Client)
    const control = service as unknown as {
        queuedEventIds: Set<string>
        flush(): Promise<void>
        syncEvent(
            id: string,
            queued: Set<string>,
            attendance: boolean,
            signup: boolean
        ): Promise<string | undefined>
        syncGuildCalendar(guildId: string): Promise<void>
    }
    return { service, control }
}

test("one cycle refreshes each affected clan calendar once after all event effects", async () => {
    const { service, control } = flushHarness()
    const order: string[] = []
    control.syncEvent = async (id) => {
        order.push(id)
        return id.startsWith("a") ? "clan-a" : "clan-b"
    }
    control.syncGuildCalendar = async (guildId) => {
        order.push(guildId)
    }
    for (let i = 0; i < 100; i++) service.queueEventSync(`a${i}`)
    service.queueEventSync("b0")
    await control.flush()
    assert.deepEqual(order.slice(-2), ["clan-a", "clan-b"])
    assert.equal(order.filter((id) => id.startsWith("clan-")).length, 2)
    assert.equal(order.length, 103)
})

test("events arriving during a flush retain their own effects and subsequent calendar refresh", async () => {
    const { service, control } = flushHarness()
    const order: string[] = []
    control.syncEvent = async (id) => {
        order.push(id)
        if (id === "first") service.queueEventSync("second")
        return "clan-a"
    }
    control.syncGuildCalendar = async (guild) => {
        order.push(guild)
    }
    service.queueEventSync("first")
    await control.flush()
    assert.deepEqual(order, ["first", "clan-a", "second", "clan-a"])
})

test("one calendar failure cannot discard another clan or newly queued work", async () => {
    const { service, control } = flushHarness()
    const events: string[] = []
    const calendars: string[] = []
    control.syncEvent = async (id) => {
        events.push(id)
        return id
    }
    control.syncGuildCalendar = async (id) => {
        calendars.push(id)
        if (id === "a") {
            service.queueEventSync("c")
            throw new Error("backend unavailable")
        }
    }
    service.queueEventSync("a")
    service.queueEventSync("b")
    await control.flush()
    assert.deepEqual(events, ["a", "b", "c"])
    assert.deepEqual(calendars, ["a", "b", "c"])
})

test("calendar contexts use a guild index, bounded reads and fresh data on the next pass", async (t) => {
    // The paused policy prevents Discord output after all contexts have loaded.
    t.mock.method(ConvexReactClient.prototype, "query", async () => ({
        paused: true,
    }))
    const service = new DiscordSyncService({} as Client)
    const control = service as unknown as {
        applyEventIndex(index: EventSyncIndex, initial: boolean): void
        guildCache: { get(id: string): unknown }
        loadCalendarEventContext(guildId: string, id: string): Promise<null>
        syncGuildCalendar(id: string, requested?: boolean): Promise<void>
    }
    control.guildCache.get = () => ({ config: boardConfig })
    const events: EventSyncIndex["events"] = Array.from(
        { length: 20 },
        (_, i) => ({
            id: `event-${i}`,
            guildId: i < 12 ? "a" : "b",
            status: "registration",
            gameEnd: "2099-01-01T00:00:00Z",
            updatedAt: "1",
        })
    )
    control.applyEventIndex({ events, rosters: [] }, false)
    let active = 0,
        maximum = 0
    const reads: string[] = []
    control.loadCalendarEventContext = async (_guildId, id) => {
        reads.push(id)
        active++
        maximum = Math.max(maximum, active)
        await new Promise<void>((resolve) => setImmediate(resolve))
        active--
        return null
    }
    // Explicit refresh bypasses the unrelated target-configuration check.
    await control.syncGuildCalendar("a", true)
    assert.equal(reads.length, 12)
    assert.ok(reads.every((id) => Number(id.slice(6)) < 12))
    assert.equal(maximum, 4)
    await control.syncGuildCalendar("a", true)
    assert.equal(reads.length, 24, "no stale cross-cycle context cache")
    control.applyEventIndex({ events: events.slice(12), rosters: [] }, false)
    await control.syncGuildCalendar("a", true)
    assert.equal(reads.length, 24, "removed events leave the guild index")
})

test("stopping sync waits for the active cycle and cannot rearm after it settles", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const { service, control } = flushHarness()
    let finish!: () => void
    const active = new Promise<void>((resolve) => {
        finish = resolve
    })
    let calls = 0,
        drained = false
    control.syncEvent = async () => {
        calls++
        await active
        return undefined
    }
    service.queueEventSync("one")
    service.triggerInteractiveFlush()
    t.mock.timers.tick(1)
    for (let i = 0; i < 4; i++) await Promise.resolve()
    const stopping = service.stop().then(() => {
        drained = true
    })
    service.queueEventSync("two")
    service.triggerInteractiveFlush()
    await Promise.resolve()
    assert.equal(calls, 1)
    assert.equal(drained, false)
    finish()
    await stopping
    t.mock.timers.tick(5000)
    assert.equal(calls, 1)
})

test("durable dispatch acknowledges only after the actual queued work finishes", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const { service, control } = flushHarness()
    const order: string[] = []
    let finish!: () => void
    const active = new Promise<void>((resolve) => {
        finish = resolve
    })
    control.syncEvent = async () => {
        order.push("sync")
        await active
        return undefined
    }
    const extra = service as unknown as {
        runScheduledReminders(): Promise<void>
    }
    extra.runScheduledReminders = async () => {
        order.push("recipients")
    }
    let acknowledged = false
    const work = service
        .enqueueScheduled(
            "event",
            "signup-reminder",
            new DurableDelivery({
                kind: "dispatch",
                id: "dispatch",
                token: "owner",
            }),
            "2026-11-12T12:00:00Z"
        )
        .then(() => {
            acknowledged = true
            order.push("ack")
        })
    t.mock.timers.tick(1)
    for (let i = 0; i < 5; i++) await Promise.resolve()
    assert.equal(acknowledged, false)
    finish()
    await work
    assert.deepEqual(order, ["sync", "recipients", "ack"])
    await service.stop()
})

test("failed or stopped main-process work rejects the durable acknowledgment", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const { service, control } = flushHarness()
    control.syncEvent = async () => {
        throw new Error("Discord unavailable")
    }
    const delivery = new DurableDelivery({
        kind: "dispatch",
        id: "dispatch",
        token: "owner",
    })
    const work = service.enqueueScheduled(
        "event",
        "refresh-announcement",
        delivery,
        "2026-11-12T12:00:00Z"
    )
    const rejected = assert.rejects(work, /Discord unavailable/)
    t.mock.timers.tick(1)
    await rejected
    const queued = service.enqueueScheduled(
        "second",
        "refresh-announcement",
        delivery,
        "2026-11-12T12:00:00Z"
    )
    const stopped = assert.rejects(queued, /stopped before dispatch/)
    await service.stop()
    await stopped
})

test("thread sync failure does not block either reminder or acknowledge failed publication work", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const { service, control } = flushHarness()
    control.syncEvent = async () => {
        throw new Error(
            "Event resource creation uncertain; operator reconciliation required"
        )
    }
    const attempted: string[] = []
    const extra = service as unknown as {
        runScheduledReminders(id: string, work: { kind: string }): Promise<void>
    }
    extra.runScheduledReminders = async (_id, work) => {
        attempted.push(work.kind)
        if (work.kind === "signup-reminder")
            throw new Error("Recipient lookup failed")
    }
    const delivery = new DurableDelivery({
        kind: "dispatch",
        id: "dispatch",
        token: "owner",
    })
    const enqueue = (kind: string) =>
        service.enqueueScheduled(
            "event",
            kind,
            delivery,
            "2099-01-01T00:00:00Z"
        )
    const signup = assert.rejects(
        enqueue("signup-reminder"),
        /Recipient lookup failed/
    )
    const attendance = enqueue("attendance-reminder")
    const publication = assert.rejects(
        enqueue("refresh-announcement"),
        /creation uncertain/
    )
    t.mock.timers.tick(1)
    await Promise.all([signup, attendance, publication])
    assert.deepEqual(attempted, ["signup-reminder", "attendance-reminder"])
    await service.stop()
})

test("late attendance dispatches finish without fetching Discord or sending historical reminders", async () => {
    // An empty Discord client makes any attempt to deliver a reminder fail.
    const { service } = flushHarness()
    const extra = service as unknown as {
        loadEventSyncContext(id: string): Promise<EventSyncContext>
        guildCache: { get(id: string): GuildRuntimeData }
        runScheduledReminders(id: string, work: { kind: string }): Promise<void>
    }
    const event = boardEvent({
        status: "starting",
        meetingStart: "2000-01-01T00:00:00Z",
    })
    extra.loadEventSyncContext = async () => ({
        event,
        roster: null,
        syncState: null,
        userDisplayNames: {},
    })
    extra.guildCache.get = () => ({ ...boardPayload(event), squadPresets: [] })
    await extra.runScheduledReminders(event.id, { kind: "attendance-reminder" })
    event.meetingStart = "invalid"
    await extra.runScheduledReminders(event.id, { kind: "attendance-reminder" })
    await service.stop()
})

test("failed publication remains blocked for started, concluded, missing or invalid events", async (t) => {
    const now = new Date("2026-11-29T18:30:00Z").getTime()
    t.mock.method(Date, "now", () => now)
    const { service } = flushHarness()
    const extra = service as unknown as {
        loadEventSyncContext(id: string): Promise<EventSyncContext | null>
        runScheduledReminders(
            id: string,
            work: { kind: string },
            failedSync: { error: unknown }
        ): Promise<void>
    }
    const error = new Error("Event resource creation uncertain")
    for (const event of [
        boardEvent({ meetingStart: "2026-11-29T18:29:59Z" }),
        boardEvent({ meetingStart: "2026-11-29T18:30:00Z" }),
        boardEvent({ meetingStart: "invalid" }),
        boardEvent({
            status: "concluded",
            meetingStart: "2099-01-01T00:00:00Z",
        }),
        null,
    ]) {
        extra.loadEventSyncContext = async () =>
            event
                ? { event, roster: null, syncState: null, userDisplayNames: {} }
                : null
        for (const kind of ["signup-reminder", "attendance-reminder"])
            await assert.rejects(
                extra.runScheduledReminders("event", { kind }, { error }),
                (caught: unknown) => caught === error
            )
    }
    await service.stop()
})

test("existing upcoming events next week and later may bypass publication failure", async () => {
    const { service } = flushHarness()
    const extra = service as unknown as {
        loadEventSyncContext(id: string): Promise<EventSyncContext>
        guildCache: { get(id: string): undefined }
        runScheduledReminders(
            id: string,
            work: { kind: string },
            failedSync: { error: unknown }
        ): Promise<void>
    }
    extra.guildCache.get = () => undefined
    for (const days of [1, 7, 30]) {
        const event = boardEvent({
            meetingStart: new Date(Date.now() + days * 86400000).toISOString(),
        })
        extra.loadEventSyncContext = async () => ({
            event,
            roster: null,
            syncState: null,
            userDisplayNames: {},
        })
        // Reaching the normal configuration check proves the old event is
        // admitted without treating its failed publication as a prerequisite.
        for (const kind of ["signup-reminder", "attendance-reminder"])
            await assert.rejects(
                extra.runScheduledReminders(
                    event.id,
                    { kind },
                    { error: new Error("Publication blocked") }
                ),
                /Guild configuration is not loaded/
            )
    }
    await service.stop()
})

async function settleStartup() {
    for (let i = 0; i < 30; i++) await Promise.resolve()
}

for (const failingRead of ["guild snapshot", "event index"] as const) {
    test(`sync startup recovers a timed-out ${failingRead} and releases partial subscriptions`, async (t) => {
        t.mock.timers.enable({ apis: ["setTimeout"] })
        let reads = 0
        let subscriptions = 0
        let released = 0
        const snapshot = {
            guilds: [
                {
                    id: "guild-record",
                    discordId: boardConfig.guildId,
                    updatedAt: "1",
                },
            ],
            configs: [boardConfig],
            groups: [],
            calendarItems: [],
            squadPresets: [],
            topicPresets: [],
        }
        t.mock.method(ConvexReactClient.prototype, "query", async () => {
            reads++
            if (reads === (failingRead === "guild snapshot" ? 1 : 2))
                throw new Error("Function execution timed out")
            // Each attempt reads the guild snapshot before the event index.
            if (failingRead === "guild snapshot")
                return reads === 2 ? snapshot : { events: [], rosters: [] }
            return reads === 1 || reads === 3
                ? snapshot
                : { events: [], rosters: [] }
        })
        t.mock.method(ConvexReactClient.prototype, "watchQuery", () => ({
            onUpdate: () => {
                subscriptions++
                return () => {
                    released++
                }
            },
        }))
        const service = new DiscordSyncService({} as Client)
        const starting = service.start()
        assert.equal(
            service.start(),
            starting,
            "concurrent starts share initialization"
        )
        let ready = false
        void starting.then(() => {
            ready = true
        })
        await settleStartup()
        assert.equal(
            ready,
            false,
            "dependent dispatch worker must wait for recovery"
        )
        assert.equal(released, failingRead === "event index" ? 1 : 0)
        t.mock.timers.tick(999)
        await settleStartup()
        assert.equal(ready, false)
        t.mock.timers.tick(1)
        await starting
        assert.equal(service.getGuildConfig(boardConfig.guildId), boardConfig)
        assert.equal(
            subscriptions - released,
            2,
            "exactly one subscription per snapshot"
        )
        await service.stop()
        assert.equal(subscriptions, released)
    })
}

test("shutdown cancels startup backoff without another backend request", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    let reads = 0
    t.mock.method(ConvexReactClient.prototype, "query", async () => {
        reads++
        throw new Error("Function execution timed out")
    })
    const service = new DiscordSyncService({} as Client)
    const starting = service.start()
    await settleStartup()
    await service.stop()
    await starting
    t.mock.timers.tick(60_000)
    await settleStartup()
    assert.equal(reads, 1)
})

test("repeated startup failures back off at thirty seconds and keep retrying", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    let reads = 0
    t.mock.method(ConvexReactClient.prototype, "query", async () => {
        reads++
        throw new Error("Backend unavailable")
    })
    const service = new DiscordSyncService({} as Client)
    const starting = service.start()
    await settleStartup()
    for (const delay of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
        const previousReads = reads
        t.mock.timers.tick(delay - 1)
        await settleStartup()
        assert.equal(reads, previousReads)
        t.mock.timers.tick(1)
        await settleStartup()
        assert.equal(reads, previousReads + 1)
    }
    await service.stop()
    await starting
})
