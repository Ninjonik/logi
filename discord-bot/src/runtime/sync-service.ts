import { syncRegistrationSnapshot } from "../events/registration-summary"
import { processAttendanceReminders } from "../sync/attendance-reminders"
import type { DurableDelivery } from "./durable-delivery"
import { botWorkBudget } from "./work-budget"
import { TaskOwner } from "./task-owner"
import type { Client } from "discord.js"

import {
    buildEventSignatureMap,
    buildGuildPayload as buildGuildPayloadShared,
    getChangedEventIds,
} from "../../../src/application/discord-sync/payload-builder"
import type { EventSyncContext, EventSyncIndex, SyncPayload } from "../types"
import { refreshEventAnnouncement } from "../events/refresh-announcement"
import { processSignupReminders } from "../sync/signup-reminders"
import { isHistoricalConcludedEvent } from "../sync/relevance"
import { processMatchRecaps } from "../sync/match-recaps"
import { makeFunctionReference } from "convex/server"
import { getCalendarSyncVersion } from "../sync/work"
import type { CalendarSyncPayload } from "../types"
import { logError, logInfo, logWarn } from "../log"
import { syncCalendarPanel } from "../sync/panels"
import { convex, references } from "../convex"
import { mapConcurrent } from "./work-queue"
import { syncGuildPayload } from "../sync"
import { WorkQueue } from "./work-queue"
import { env } from "../environment"

import {
    GuildCache,
    hasConfiguredClanDiscordTarget,
    type GuildRuntimeData,
} from "./guild-cache"

type EventIndexRecord = EventSyncIndex["events"][number]
type RosterIndexRecord = EventSyncIndex["rosters"][number]

// A player expects their own interaction to be reflected straight away. Once
// a flush is already pending or writing to Discord, a short window still lets
// concurrent clicks share that work instead of creating a message edit per
// click.
export function interactiveFlushDelay(input: {
    isFlushing: boolean
    hasScheduledFlush: boolean
}) {
    return input.isFlushing || input.hasScheduledFlush ? 250 : 0
}

type ScheduledWork = {
    kind: string
    dueAt: string
    delivery: DurableDelivery
    resolve(): void
    reject(error: unknown): void
}
export class DiscordSyncService {
    private readonly scheduledWork = new Map<string, ScheduledWork[]>()
    private readonly calendarRequests = new Map<
        string,
        Array<{ resolve(): void; reject(error: unknown): void }>
    >()
    private readonly tasks = new TaskOwner()
    private readonly queuedEventIds = new Set<string>()
    private readonly interactiveEventIds = new Set<string>()
    private readonly queuedAttendanceReminderEventIds = new Set<string>()
    private readonly queuedSignupReminderEventIds = new Set<string>()
    private readonly queuedGuildIds = new Set<string>()
    private readonly queuedCalendarGuildIds = new Set<string>()
    private readonly guildCache = new GuildCache()
    private readonly eventIndexById = new Map<string, EventIndexRecord>()
    private readonly eventIdsByGuild = new Map<string, string[]>()
    private readonly rosterIndexByEventId = new Map<string, RosterIndexRecord>()
    private readonly eventSignatureById = new Map<string, string>()

    private readonly cards = new WorkQueue({
        concurrency: 2,
        lane: "realtime",
        onError: (error) =>
            logError("sync-service", "Announcement refresh failed", { error }),
    })
    private readonly events = new WorkQueue({ concurrency: 2 })
    private readonly guilds = new WorkQueue({ concurrency: 2 })
    private readonly calendars = new WorkQueue({
        concurrency: 1,
        onError: (error) =>
            logError("sync-service", "Calendar sync failed", { error }),
    })
    private readonly cardRetries = new Map<
        string,
        { timer: ReturnType<typeof setTimeout>; attempt: number }
    >()

    private eventIndexUnsubscribe?: () => void
    private flushTimer?: ReturnType<typeof setTimeout>
    private flushDueAt?: number
    private isFlushing = false
    private flushing?: Promise<void>
    private fullResyncRequested = false
    private starting?: Promise<void | undefined>
    private cancelStartupRetry?: () => void

    constructor(private readonly client: Client) {}

    start() {
        return (this.starting ??= this.tasks.run(async () => {
            let retryMs = 1000
            while (!this.tasks.stopped) {
                try {
                    await this.initialize()
                    return
                } catch (error) {
                    this.guildCache.disconnect()
                    this.eventIndexUnsubscribe?.()
                    this.eventIndexUnsubscribe = undefined
                    if (this.tasks.stopped) return
                    logWarn("sync-service", "Sync startup failed; retrying", {
                        error,
                        retryMs,
                    })
                    await new Promise<void>((resolve) => {
                        const timer = setTimeout(() => {
                            this.cancelStartupRetry = undefined
                            resolve()
                        }, retryMs)
                        this.cancelStartupRetry = () => {
                            clearTimeout(timer)
                            this.cancelStartupRetry = undefined
                            resolve()
                        }
                    })
                    retryMs = Math.min(retryMs * 2, 30_000)
                }
            }
        }))
    }

    private async initialize() {
        if (this.tasks.stopped) return
        logInfo("sync-service", "Starting sync service")
        await this.guildCache.start((guildIds) => {
            for (const guildId of guildIds) {
                const runtime = this.guildCache.get(guildId)
                if (runtime && hasConfiguredClanDiscordTarget(runtime)) {
                    this.queueGuildSync(guildId)
                }
            }
            this.scheduleFlush(250)
        })

        if (this.tasks.stopped) return
        const initialIndex = (await convex.query(
            references.listEventSyncIndex,
            {
                secret: env.internalSecret,
                compact: true,
            }
        )) as EventSyncIndex
        if (this.tasks.stopped) return
        this.applyEventIndex(initialIndex, true)
        logInfo("sync-service", "Loaded initial event index", {
            eventCount: initialIndex.events.length,
            rosterCount: initialIndex.rosters.length,
        })

        const watch = convex.watchQuery(references.listEventSyncIndex, {
            secret: env.internalSecret,
            compact: true,
        })
        this.eventIndexUnsubscribe = watch.onUpdate(() => {
            try {
                const index = watch.localQueryResult() as
                    EventSyncIndex | undefined
                if (!index) {
                    return
                }

                this.applyEventIndex(index, false)
                logInfo("sync-service", "Convex event index updated", {
                    eventCount: index.events.length,
                    rosterCount: index.rosters.length,
                })
                this.scheduleFlush(250)
            } catch (error) {
                logError(
                    "sync-service",
                    "Failed to process event sync index update",
                    { error }
                )
            }
        })

        this.requestFullResync()
    }

    enqueueScheduled(
        eventId: string,
        kind: string,
        delivery: DurableDelivery,
        dueAt: string
    ): Promise<void> {
        if (this.tasks.stopped)
            return Promise.reject(new Error("Sync is stopping"))
        return botWorkBudget.suspend(
            () =>
                new Promise<void>((resolve, reject) => {
                    const work = this.scheduledWork.get(eventId) ?? []
                    work.push({ kind, delivery, dueAt, resolve, reject })
                    this.scheduledWork.set(eventId, work)
                    this.queueEventSync(eventId)
                    this.triggerInteractiveFlush()
                })
        )
    }

    stop() {
        this.cancelStartupRetry?.()
        for (const work of this.scheduledWork.values())
            for (const item of work)
                item.reject(new Error("Sync stopped before dispatch started"))
        this.scheduledWork.clear()
        for (const requests of this.calendarRequests.values())
            for (const request of requests)
                request.reject(
                    new Error("Sync stopped before calendar refresh")
                )
        this.calendarRequests.clear()
        for (const retry of this.cardRetries.values()) clearTimeout(retry.timer)
        this.cardRetries.clear()
        const drains = [
            this.cards.stop(),
            this.events.stop(),
            this.guilds.stop(),
            this.calendars.stop(),
        ]
        this.eventIndexUnsubscribe?.()
        this.guildCache.stop()
        if (this.flushTimer) {
            clearTimeout(this.flushTimer)
            this.flushTimer = undefined
            this.flushDueAt = undefined
        }
        return Promise.all([...drains, this.tasks.stop()]).then(() => {})
    }

    queueEventSync(eventId: string, interactive = true) {
        if (this.tasks.stopped) return
        this.queuedEventIds.add(eventId)
        if (interactive) this.interactiveEventIds.add(eventId)
        const retry = this.cardRetries.get(eventId)
        if (retry) clearTimeout(retry.timer)
        this.cardRetries.delete(eventId)
        this.queueCard(eventId, 0, interactive ? 1 : 0)
        logInfo("sync-service", "Queued event sync", {
            eventId,
            queuedEvents: this.queuedEventIds.size,
        })
    }

    queueGuildSync(guildId: string) {
        if (this.tasks.stopped) return
        this.queuedGuildIds.add(guildId)
        logInfo("sync-service", "Queued guild sync", {
            guildId,
            queuedGuilds: this.queuedGuildIds.size,
        })
    }

    queueAttendanceReminder(eventId: string) {
        this.queuedAttendanceReminderEventIds.add(eventId)
        this.queueEventSync(eventId)
    }

    queueSignupReminder(eventId: string) {
        this.queuedSignupReminderEventIds.add(eventId)
        this.queueEventSync(eventId)
    }

    /** Redraws one workspace's calendar panel now (a panel request). */
    async refreshCalendar(guildId: string) {
        if (!this.guildCache.get(guildId)?.config)
            throw new Error("Workspace configuration not loaded yet.")
        if (this.tasks.stopped) throw new Error("Sync is stopping")
        return botWorkBudget.suspend(
            () =>
                new Promise<void>((resolve, reject) => {
                    const requests = this.calendarRequests.get(guildId) ?? []
                    requests.push({ resolve, reject })
                    this.calendarRequests.set(guildId, requests)
                    if (!this.queueCalendar(guildId)) {
                        this.calendarRequests.delete(guildId)
                        for (const request of requests)
                            request.reject(new Error("Calendar queue is full"))
                    }
                })
        )
    }

    getGuildConfig(guildId: string) {
        return this.guildCache.get(guildId)?.config
    }

    /** The current payload of one event, for DMs sent outside the sync loop. */
    async loadEventPayload(eventId: string): Promise<SyncPayload | null> {
        const context = await this.loadEventSyncContext(eventId)
        if (!context) return null
        const runtime = this.guildCache.get(context.event.guildId)
        if (!runtime?.config) return null
        return buildGuildPayload(runtime, [context])
    }

    triggerSoon(delayMs = 2000) {
        logInfo("sync-service", "Triggering scheduled flush", {
            delayMs,
            queuedGuilds: this.queuedGuildIds.size,
            queuedEvents: this.queuedEventIds.size,
        })
        this.scheduleFlush(delayMs)
    }

    /**
     * Flush a player-driven event update immediately when idle. During an
     * existing sync, retain a small coalescing window for simultaneous clicks.
     */
    triggerInteractiveFlush() {
        const delayMs = interactiveFlushDelay({
            isFlushing: this.isFlushing,
            hasScheduledFlush: Boolean(this.flushTimer),
        })
        logInfo("sync-service", "Triggering interactive flush", {
            delayMs,
            queuedGuilds: this.queuedGuildIds.size,
            queuedEvents: this.queuedEventIds.size,
        })
        this.scheduleFlush(delayMs)
    }

    requestFullResync() {
        this.fullResyncRequested = true
        logInfo("sync-service", "Full resync requested")
        this.scheduleFlush(250)
    }

    private scheduleFlush(delayMs: number) {
        if (this.tasks.stopped) return
        if (this.flushTimer) {
            const nextDueAt = Date.now() + delayMs
            if (this.flushDueAt && this.flushDueAt <= nextDueAt) {
                logInfo("sync-service", "Flush already scheduled", { delayMs })
                return
            }

            clearTimeout(this.flushTimer)
            this.flushTimer = undefined
            this.flushDueAt = undefined
            logInfo("sync-service", "Flush already scheduled", { delayMs })
        }

        logInfo("sync-service", "Scheduling flush", {
            delayMs,
            queuedGuilds: this.queuedGuildIds.size,
            queuedEvents: this.queuedEventIds.size,
            fullResyncRequested: this.fullResyncRequested,
        })
        this.flushDueAt = Date.now() + delayMs
        this.flushTimer = setTimeout(() => {
            this.flushTimer = undefined
            this.flushDueAt = undefined
            this.admit()
            if (this.flushing) return
            void this.tasks
                .run(() => this.flush())
                .catch((error) => {
                    logError("sync-service", "Flush crashed unexpectedly", {
                        error,
                    })
                })
        }, delayMs)
    }

    /** Admission never waits for the current drain or for network operations. */
    private admit() {
        if (this.tasks.stopped) return
        if (this.fullResyncRequested) {
            this.fullResyncRequested = false
            for (const guildId of this.guildCache.getAllGuildIds()) {
                const runtime = this.guildCache.get(guildId)
                if (runtime && hasConfiguredClanDiscordTarget(runtime))
                    this.queuedGuildIds.add(guildId)
            }
        }
        for (const guildId of this.queuedGuildIds) {
            if (
                this.guilds.enqueue(guildId, async () => {
                    try {
                        await this.syncGuild(guildId, new Set())
                    } catch (error) {
                        logError(
                            "sync-service",
                            "Discord bot guild sync failed",
                            { guildId, error }
                        )
                    } finally {
                        this.schedulePending()
                    }
                })
            )
                this.queuedGuildIds.delete(guildId)
        }
        for (const eventId of this.queuedEventIds) {
            if (
                this.events.enqueue(
                    eventId,
                    () => this.processEvent(eventId),
                    eventId,
                    this.interactiveEventIds.has(eventId) ? 1 : 0
                )
            ) {
                this.queuedEventIds.delete(eventId)
                this.interactiveEventIds.delete(eventId)
            }
        }
    }

    private flush(): Promise<void> {
        if (this.tasks.stopped) return Promise.resolve()
        this.admit()
        return (this.flushing ??= this.drainQueues().finally(() => {
            this.flushing = undefined
        }))
    }

    private async drainQueues() {
        this.isFlushing = true
        try {
            do {
                this.admit()
                await Promise.all([this.guilds.drain(), this.events.drain()])
                for (const guildId of this.queuedCalendarGuildIds) {
                    if (this.queueCalendar(guildId))
                        this.queuedCalendarGuildIds.delete(guildId)
                }
                await this.calendars.drain()
            } while (
                !this.tasks.stopped &&
                (this.fullResyncRequested ||
                    this.queuedGuildIds.size ||
                    this.queuedEventIds.size ||
                    this.queuedCalendarGuildIds.size)
            )
        } finally {
            this.isFlushing = false
            logInfo("sync-service", "Sync queue status", {
                budget: botWorkBudget.snapshot(),
                cards: this.cards.snapshot(),
                events: this.events.snapshot(),
                guilds: this.guilds.snapshot(),
                calendars: this.calendars.snapshot(),
            })
        }
    }

    private schedulePending() {
        if (this.queuedEventIds.size || this.queuedGuildIds.size)
            this.scheduleFlush(0)
    }

    private queueCard(eventId: string, attempt = 0, priority: 0 | 1 = 1) {
        if (this.tasks.stopped) return
        if (
            !this.cards.enqueue(
                eventId,
                async () => {
                    try {
                        const payload = await this.loadEventPayload(eventId)
                        if (payload) await this.refreshCard(eventId, payload)
                        const retry = this.cardRetries.get(eventId)
                        if (retry) clearTimeout(retry.timer)
                        this.cardRetries.delete(eventId)
                    } catch (error) {
                        logWarn(
                            "sync-service",
                            "Announcement refresh retained for retry",
                            { eventId, attempt, error }
                        )
                        // A newer pending refresh supersedes this retry. Uncertain sends still
                        // pass through the existing publication journal, never a raw resend.
                        if (
                            !this.tasks.stopped &&
                            !this.cardRetries.has(eventId) &&
                            attempt < 4
                        ) {
                            const timer = setTimeout(
                                () => {
                                    this.cardRetries.delete(eventId)
                                    this.queueCard(eventId, attempt + 1)
                                },
                                Math.min(1000 * 2 ** attempt, 30_000)
                            )
                            timer.unref()
                            this.cardRetries.set(eventId, { timer, attempt })
                        }
                    }
                },
                eventId,
                priority
            )
        ) {
            logWarn(
                "sync-service",
                "Announcement queue is full; retaining event sync",
                { eventId }
            )
            this.queuedEventIds.add(eventId)
        }
    }

    private async refreshCard(eventId: string, payload: SyncPayload) {
        await refreshEventAnnouncement(this.client, payload, eventId, false)
    }

    private async processEvent(eventId: string) {
        const scheduled = this.scheduledWork.get(eventId) ?? []
        this.scheduledWork.delete(eventId)
        const attendance = this.queuedAttendanceReminderEventIds.delete(eventId)
        const signup = this.queuedSignupReminderEventIds.delete(eventId)
        let failed: { error: unknown } | undefined
        try {
            const calendar = await this.syncEvent(
                eventId,
                new Set([eventId]),
                attendance,
                signup,
                scheduled.length > 0
            )
            if (calendar) this.queuedCalendarGuildIds.add(calendar)
            this.queueCard(eventId, 0, 0)
        } catch (error) {
            failed = { error }
            logError("sync-service", "Discord bot queued event sync failed", {
                eventId,
                error,
            })
        }
        for (const work of scheduled) {
            if (
                failed &&
                work.kind !== "signup-reminder" &&
                work.kind !== "attendance-reminder"
            ) {
                work.reject(failed.error)
                continue
            }
            try {
                await this.runScheduledReminders(eventId, work, failed)
                work.resolve()
            } catch (error) {
                work.reject(error)
            }
        }
        this.schedulePending()
    }

    private queueCalendar(guildId: string) {
        return this.calendars.enqueue(guildId, async () => {
            const requests = this.calendarRequests.get(guildId) ?? []
            this.calendarRequests.delete(guildId)
            try {
                await this.syncGuildCalendar(guildId, requests.length > 0)
                for (const request of requests) request.resolve()
            } catch (error) {
                for (const request of requests) request.reject(error)
                throw error
            }
        })
    }

    private applyEventIndex(index: EventSyncIndex, initialLoad: boolean) {
        const nextEventIndexById = new Map(
            index.events.map((event) => [event.id, event])
        )
        const {
            rosterIndexByEventId: nextRosterIndexByEventId,
            signatures: nextEventSignatureById,
        } = buildEventSignatureMap(index)
        const queuedDueToIndexChanges = getChangedEventIds(
            nextEventSignatureById,
            this.eventSignatureById,
            initialLoad
        ).filter(
            (eventId) =>
                !isHistoricalConcludedEvent(nextEventIndexById.get(eventId)!)
        )
        for (const eventId of queuedDueToIndexChanges) {
            this.queueEventSync(eventId, !initialLoad)
        }

        for (const [id, event] of this.eventIndexById)
            if (!nextEventIndexById.has(id))
                this.queuedGuildIds.add(event.guildId)
        this.eventIdsByGuild.clear()
        this.eventIndexById.clear()
        this.rosterIndexByEventId.clear()
        this.eventSignatureById.clear()

        for (const [eventId, event] of nextEventIndexById) {
            this.eventIndexById.set(eventId, event)
            if (!isHistoricalConcludedEvent(event)) {
                const ids = this.eventIdsByGuild.get(event.guildId) ?? []
                ids.push(eventId)
                this.eventIdsByGuild.set(event.guildId, ids)
            }
        }
        for (const [eventId, roster] of nextRosterIndexByEventId) {
            this.rosterIndexByEventId.set(eventId, roster)
        }
        for (const [eventId, signature] of nextEventSignatureById) {
            this.eventSignatureById.set(eventId, signature)
        }

        if (queuedDueToIndexChanges.length > 0) {
            logInfo(
                "sync-service",
                initialLoad
                    ? "Queued events from initial index load"
                    : "Queued events from Convex index changes",
                {
                    eventIds: queuedDueToIndexChanges,
                    count: queuedDueToIndexChanges.length,
                }
            )
        }
    }

    private async syncGuild(guildId: string, queuedEventIds: Set<string>) {
        const runtime = this.guildCache.get(guildId)
        if (!runtime?.config) {
            logWarn(
                "sync-service",
                "Skipping guild sync because config is missing",
                { guildId }
            )
            return
        }
        if (!hasConfiguredClanDiscordTarget(runtime)) {
            logInfo(
                "sync-service",
                "Skipping guild sync because clan Discord settings are empty",
                { guildId }
            )
            return
        }

        // Never prefetch every event and carry that snapshot through slow guild work.
        // All event effects enter the same keyed lane, regardless of their trigger.
        for (const eventId of this.eventIdsByGuild.get(guildId) ?? [])
            this.queueEventSync(eventId, false)
        this.schedulePending()
        const payload = buildGuildPayload(runtime, [])
        await syncGuildPayload(
            this.client,
            queuedEventIds,
            payload,
            "guild_only"
        )
        this.queuedCalendarGuildIds.add(guildId)
        // Rebuild/purge the summary from fresh contexts after maintenance. These
        // snapshots are used only for the summary, never later event writes.
        const contexts = await mapConcurrent(
            this.eventIdsByGuild.get(guildId) ?? [],
            4,
            (eventId) => this.loadEventSyncContext(eventId)
        )
        await syncRegistrationSnapshot(
            this.client,
            buildGuildPayload(runtime, contexts),
            true
        )
    }

    private async syncEvent(
        eventId: string,
        queuedEventIds: Set<string>,
        attendanceReminderDue: boolean,
        signupReminderDue: boolean,
        strict = false
    ) {
        const context = await this.loadEventSyncContext(eventId)
        if (!context) {
            logWarn(
                "sync-service",
                "Skipping event sync because context was not found",
                { eventId }
            )
            return
        }

        const runtime = this.guildCache.get(context.event.guildId)
        if (!runtime?.config) {
            if (strict) throw new Error("Guild configuration is not loaded")
            logWarn(
                "sync-service",
                "Skipping event sync because guild config is missing",
                {
                    eventId,
                    guildId: context.event.guildId,
                }
            )
            return
        }
        if (!hasConfiguredClanDiscordTarget(runtime)) {
            logInfo(
                "sync-service",
                "Skipping event sync because clan Discord settings are empty",
                {
                    eventId,
                    guildId: context.event.guildId,
                }
            )
            return
        }

        const payload = buildGuildPayload(runtime, [context])
        logInfo("sync-service", "Syncing single event payload", {
            eventId,
            guildId: context.event.guildId,
            rosterCount: payload.rosters.length,
            hasSyncState: payload.syncStates.length > 0,
        })
        await syncGuildPayload(
            this.client,
            queuedEventIds,
            payload,
            "events_only",
            attendanceReminderDue ? new Set([eventId]) : new Set(),
            strict
        )
        if (signupReminderDue) {
            // The recipients come from the clan's assignments, read once per
            // due reminder rather than kept in the guild cache subscription.
            const assignments = await this.loadGuildAssignments(
                context.event.guildId
            )
            await processSignupReminders(
                this.client,
                { ...payload, assignments },
                new Set([eventId])
            )
        }
        await processMatchRecaps(this.client, eventId)
        if (
            context.syncState?.lastCalendarSyncVersion !==
            getCalendarSyncVersion(context.event)
        ) {
            return context.event.guildId
        }
    }

    private async runScheduledReminders(
        eventId: string,
        work: ScheduledWork,
        failedSync?: { error: unknown }
    ) {
        const context = await this.loadEventSyncContext(eventId)
        // Only upcoming events may bypass a failed publication. Preserve the
        // existing blocked dispatches for events whose meeting already began.
        if (
            failedSync &&
            (!context ||
                context.event.status === "concluded" ||
                !(Date.parse(context.event.meetingStart) > Date.now()))
        )
            throw failedSync.error
        if (!context) return
        const runtime = this.guildCache.get(context.event.guildId)
        if (!runtime?.config)
            throw new Error("Guild configuration is not loaded")
        if (!hasConfiguredClanDiscordTarget(runtime)) return
        const payload = buildGuildPayload(runtime, [context])
        if (work.kind === "signup-reminder") {
            const assignments = await this.loadGuildAssignments(
                context.event.guildId
            )
            await processSignupReminders(
                this.client,
                { ...payload, assignments },
                new Set([eventId]),
                { delivery: work.delivery, dueAt: work.dueAt }
            )
        }
        if (work.kind === "attendance-reminder") {
            // Retried dispatches must not send historical reminders after the
            // meeting has started, even when event publication is still stuck.
            const meetingStart = Date.parse(context.event.meetingStart)
            if (!Number.isFinite(meetingStart) || Date.now() >= meetingStart)
                return
            await processAttendanceReminders(
                this.client,
                this.queuedEventIds,
                payload,
                new Set([eventId]),
                undefined,
                work.delivery
            )
        }
    }

    private async loadEventSyncContext(eventId: string) {
        return (await convex.query(references.getEventSyncContext, {
            secret: env.internalSecret,
            eventId: eventId as never,
        })) as EventSyncContext | null
    }

    private async loadGuildAssignments(guildId: string) {
        return (await convex.query(references.listGuildAssignments, {
            secret: env.internalSecret,
            guildId,
        })) as SyncPayload["assignments"]
    }

    private async syncGuildCalendar(guildId: string, requested = false) {
        const runtime = this.guildCache.get(guildId)
        if (
            !runtime?.config ||
            (!requested && !hasConfiguredClanDiscordTarget(runtime))
        ) {
            return
        }

        const eventIds = this.eventIdsByGuild.get(guildId) ?? []
        const contexts = await mapConcurrent(eventIds, 4, (eventId) =>
            this.loadCalendarEventContext(guildId, eventId)
        )
        const payload: CalendarSyncPayload = {
            guild: runtime.guild,
            config: runtime.config,
            calendarItems: runtime.calendarItems,
            events: contexts.flatMap((context) =>
                context ? [context.event] : []
            ),
            syncStates: contexts.flatMap((context) =>
                context?.syncState ? [context.syncState] : []
            ),
        }
        await syncCalendarPanel(this.client, payload)
    }

    private async loadCalendarEventContext(
        guildId: string,
        eventId: string
    ): Promise<{
        event: CalendarSyncPayload["events"][number]
        syncState: CalendarSyncPayload["syncStates"][number] | null
    } | null> {
        return convex.query(
            makeFunctionReference<"query">(
                "discordSync:getCalendarEventContext"
            ),
            {
                secret: env.internalSecret,
                guildId,
                eventId,
            }
        )
    }
}

function buildGuildPayload(
    runtime: GuildRuntimeData,
    contexts: Array<EventSyncContext | null>
): SyncPayload {
    return buildGuildPayloadShared(
        runtime as GuildRuntimeData & {
            config: NonNullable<GuildRuntimeData["config"]>
        },
        contexts
    ) as SyncPayload
}
