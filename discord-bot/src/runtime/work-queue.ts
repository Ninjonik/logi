import {
    botWorkBudget,
    WorkAdmissionError,
    type WorkBudget,
    type WorkLane,
} from "./work-budget"
import { AsyncLocalStorage } from "node:async_hooks"

type Work = {
    group: string
    run: () => Promise<void>
    queuedAt: number
    priority: 0 | 1
    lane: WorkLane
    cancel?: () => void
    scope: ReturnType<typeof AsyncLocalStorage.snapshot>
}

const queues = new Set<WorkQueue>()

export async function stopAllWorkQueues() {
    await Promise.all([...queues].map((queue) => queue.stop()))
}

/** Bounded, keyed work admission. Durable callers retry rejected admission on their next poll. */
export class WorkQueue {
    private readonly pending = new Map<string, Work>()
    private readonly active = new Map<string, string>()
    private readonly paused = new Map<string, string>()
    private readonly waiters = new Set<() => void>()
    private readonly resumptions: Array<() => void> = []
    private stopped = false
    private sequence = 0
    private readonly context = new AsyncLocalStorage<{
        group: string
        active: boolean
    }>()
    private readonly admission = new Set<AbortController>()
    private lastGroup: string | undefined
    private readonly totals = {
        started: 0,
        completed: 0,
        failed: 0,
        coalesced: 0,
        rejected: 0,
        maxActive: 0,
        waitMs: 0,
        runMs: 0,
    }

    constructor(
        private readonly options: {
            concurrency: number
            capacity?: number
            now?: () => number
            onError?: (error: unknown) => void
            lane?: WorkLane
            budget?: WorkBudget
        }
    ) {
        if (!Number.isInteger(options.concurrency) || options.concurrency < 1)
            throw new Error("Invalid work concurrency.")
        if (
            options.capacity !== undefined &&
            (!Number.isInteger(options.capacity) || options.capacity < 1)
        )
            throw new Error("Invalid work capacity.")
        queues.add(this)
    }

    enqueue(
        key: string,
        run: () => Promise<void>,
        group = key,
        priority: 0 | 1 = 0,
        borrowParent = false
    ): boolean {
        if (
            this.stopped ||
            (!this.pending.has(key) &&
                this.pending.size + this.paused.size >=
                    (this.options.capacity ?? 1024))
        ) {
            this.totals.rejected++
            return false
        }
        const previous = this.pending.get(key)
        if (previous || this.active.has(key)) this.totals.coalesced++
        this.pending.set(key, {
            group,
            run: async () => {
                const ownership = { group, active: true }
                try {
                    await this.context.run(ownership, run)
                } finally {
                    ownership.active = false
                }
            },
            scope: AsyncLocalStorage.snapshot(),
            queuedAt: previous?.queuedAt ?? this.now(),
            priority: previous?.priority === 1 ? 1 : priority,
            lane:
                this.options.lane ??
                (borrowParent
                    ? (this.options.budget ?? botWorkBudget).currentLane()
                    : undefined) ??
                "background",
        })
        this.pump()
        return true
    }

    /** Commands keep every completion/error promise; only enqueue() coalesces. */
    run<T>(
        resource: string,
        work: () => Promise<T>,
        priority: 0 | 1 = 0
    ): Promise<T> {
        const owner = this.context.getStore()
        if (owner?.active && owner.group === resource)
            return Promise.reject(
                new Error("Nested work cannot reacquire its own queue resource")
            )
        const result = new Promise<T>((resolve, reject) => {
            const key = `command:${++this.sequence}`
            const accepted = this.enqueue(
                key,
                async () => {
                    try {
                        resolve(await work())
                    } catch (error) {
                        reject(error)
                        throw error
                    }
                },
                resource,
                priority,
                true
            )
            if (!accepted) {
                reject(
                    new WorkAdmissionError(
                        "Bot work queue is full or stopped",
                        this.stopped ? "stopped" : "full"
                    )
                )
                return
            }
            const pending = this.pending.get(key)
            if (pending) pending.cancel = () => reject(new WorkAdmissionError())
            // Even immediately admitted work can be waiting for the global budget.
            this.commandRejects.set(key, reject)
        })
        return (this.options.budget ?? botWorkBudget).suspend(() => result)
    }
    private readonly commandRejects = new Map<
        string,
        (error: unknown) => void
    >()

    private now() {
        return (this.options.now ?? Date.now)()
    }

    private pump() {
        while (
            this.resumptions.length &&
            this.active.size < this.options.concurrency
        )
            this.resumptions.shift()!()
        while (!this.stopped && this.active.size < this.options.concurrency) {
            const seen = new Set<string>()
            const eligible = [...this.pending].filter(([key, work]) => {
                const first = !seen.has(work.group)
                seen.add(work.group)
                return (
                    first &&
                    !this.active.has(key) &&
                    !this.paused.has(key) &&
                    ![
                        ...this.active.values(),
                        ...this.paused.values(),
                    ].includes(work.group)
                )
            })
            const priority = eligible.some(([, work]) => work.priority === 1)
                ? 1
                : 0
            const admitted = eligible.filter(
                ([, work]) => work.priority === priority
            )
            const next =
                admitted.find(([, work]) => work.group !== this.lastGroup) ??
                admitted[0]
            if (!next) break
            const [key, work] = next
            this.pending.delete(key)
            this.active.set(key, work.group)
            this.lastGroup = work.group
            const started = this.now()
            this.totals.started++
            this.totals.waitMs += Math.max(0, started - work.queuedAt)
            this.totals.maxActive = Math.max(
                this.totals.maxActive,
                this.active.size
            )
            const controller = new AbortController()
            this.admission.add(controller)
            void Promise.resolve()
                .then(() =>
                    work.scope(() =>
                        (this.options.budget ?? botWorkBudget).run(
                            work.lane,
                            work.run,
                            controller.signal,
                            {
                                pause: () => {
                                    this.active.delete(key)
                                    this.paused.set(key, work.group)
                                    this.pump()
                                },
                                resume: () =>
                                    new Promise<void>((resolve) => {
                                        this.resumptions.push(() => {
                                            this.paused.delete(key)
                                            this.active.set(key, work.group)
                                            resolve()
                                        })
                                        this.pump()
                                    }),
                            },
                            false
                        )
                    )
                )
                .then(
                    () => {
                        this.totals.completed++
                    },
                    (error) => {
                        this.commandRejects.get(key)?.(error)
                        this.totals.failed++
                        try {
                            this.options.onError?.(error)
                        } catch {
                            /* Reporting cannot strand ownership. */
                        }
                    }
                )
                .finally(() => {
                    this.totals.runMs += Math.max(0, this.now() - started)
                    this.commandRejects.delete(key)
                    this.admission.delete(controller)
                    this.active.delete(key)
                    this.paused.delete(key)
                    this.pump()
                    if (
                        !this.active.size &&
                        !this.paused.size &&
                        (!this.pending.size || this.stopped)
                    ) {
                        for (const resolve of this.waiters) resolve()
                        this.waiters.clear()
                    }
                })
        }
    }

    snapshot() {
        return {
            ...this.totals,
            active: this.active.size,
            paused: this.paused.size,
            pending: this.pending.size,
            oldestWaitMs: this.pending.size
                ? Math.max(
                      0,
                      this.now() -
                          Math.min(
                              ...[...this.pending.values()].map(
                                  (work) => work.queuedAt
                              )
                          )
                  )
                : 0,
        }
    }

    drain(): Promise<void> {
        if (
            !this.active.size &&
            !this.paused.size &&
            (!this.pending.size || this.stopped)
        )
            return Promise.resolve()
        return new Promise((resolve) => this.waiters.add(resolve))
    }

    stop(): Promise<void> {
        this.stopped = true
        for (const [key, work] of this.pending) {
            work.cancel?.()
            this.commandRejects.delete(key)
        }
        this.pending.clear()
        for (const controller of this.admission) controller.abort()
        return this.drain().finally(() => queues.delete(this))
    }
}

/** Pull work lazily rather than creating one promise/REST request per input. */
export async function mapConcurrent<T, R>(
    values: readonly T[],
    concurrency: number,
    run: (value: T, index: number) => Promise<R>
): Promise<R[]> {
    if (!Number.isInteger(concurrency) || concurrency < 1)
        throw new Error("Invalid map concurrency.")
    const results: R[] = new Array(values.length)
    let index = 0
    let failure: { error: unknown } | undefined
    await Promise.all(
        Array.from(
            { length: Math.min(concurrency, values.length) },
            async () => {
                while (!failure && index < values.length) {
                    const current = index++
                    try {
                        results[current] = await run(values[current], current)
                    } catch (error) {
                        failure ??= { error }
                    }
                }
            }
        )
    )
    // All admitted operations settle before capacity can be reused by the caller.
    if (failure) throw failure.error
    return results
}

/** Each item is admitted before its claim/read. A producer never preclaims an
 * entire backlog or drops commands when snapshots/polls overlap.
 */
export async function runWorkBatch<T>(
    queue: WorkQueue,
    values: readonly T[],
    key: (value: T) => string,
    run: (value: T) => Promise<unknown>,
    concurrency = 4
) {
    return mapConcurrent(values, concurrency, (value) =>
        queue.run(key(value), async () => {
            await run(value)
        })
    )
}
