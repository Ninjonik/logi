import { AsyncLocalStorage } from "node:async_hooks"

export type WorkLane =
    "realtime" | "interactive" | "read" | "background" | "control"
export class WorkAdmissionError extends Error {
    constructor(
        message = "Bot work admission stopped",
        readonly reason: "stopped" | "full" = "stopped"
    ) {
        super(message)
        this.name = "WorkAdmissionError"
    }
}
export type SuspensionHooks = { pause(): void; resume(): void | Promise<void> }
type Lease = { lane: WorkLane; references: number; held: boolean }
type WorkContext = { lease?: Lease; hooks?: SuspensionHooks }
type Waiter = {
    lane: WorkLane
    resolve(lease: Lease): void
    reject(error: Error): void
    signal?: AbortSignal
    abort(): void
}

/** Process-wide work budget. Nested I/O retains its parent's permit; queued
 * child commands yield and reacquire capacity to avoid orchestration deadlocks.
 * Renewals/acknowledgments have reserved capacity. No active I/O is preempted.
 */
export class WorkBudget {
    private readonly context = new AsyncLocalStorage<WorkContext>()
    private readonly active: Record<WorkLane, number> = {
        realtime: 0,
        read: 0,
        interactive: 0,
        background: 0,
        control: 0,
    }
    private readonly waiting: Waiter[] = []
    private readonly idle = new Set<() => void>()
    constructor(
        private readonly limits: Record<WorkLane, number> = {
            realtime: 2,
            read: 2,
            interactive: 4,
            background: 6,
            control: 2,
        },
        private readonly capacity = 2048
    ) {
        if (
            !Number.isInteger(capacity) ||
            capacity < 1 ||
            Object.values(limits).some((n) => !Number.isInteger(n) || n < 1)
        )
            throw new Error("Invalid bot work budget")
    }

    private acquire(lane: WorkLane, signal?: AbortSignal): Promise<Lease> {
        if (signal?.aborted) return Promise.reject(new WorkAdmissionError())
        if (this.active[lane] < this.limits[lane]) {
            this.active[lane]++
            return Promise.resolve({
                lane,
                references: 1,
                held: true,
            })
        }
        if (this.waiting.length >= this.capacity)
            return Promise.reject(
                new WorkAdmissionError("Bot work budget is full", "full")
            )
        return new Promise((resolve, reject) => {
            const waiter: Waiter = {
                lane,
                resolve,
                reject,
                signal,
                abort: () => {
                    const index = this.waiting.indexOf(waiter)
                    if (index >= 0) this.waiting.splice(index, 1)
                    reject(new WorkAdmissionError())
                },
            }
            signal?.addEventListener("abort", waiter.abort, { once: true })
            this.waiting.push(waiter)
        })
    }
    private release(lease: Lease) {
        if (--lease.references || !lease.held) return
        lease.held = false
        this.active[lease.lane]--
        this.pump()
        if (
            !this.waiting.length &&
            Object.values(this.active).every((n) => n === 0)
        ) {
            for (const resolve of this.idle) resolve()
            this.idle.clear()
        }
    }
    private pump() {
        for (let i = 0; i < this.waiting.length;) {
            const waiter = this.waiting[i]
            if (this.active[waiter.lane] >= this.limits[waiter.lane]) {
                i++
                continue
            }
            this.waiting.splice(i, 1)
            waiter.signal?.removeEventListener("abort", waiter.abort)
            this.active[waiter.lane]++
            waiter.resolve({
                lane: waiter.lane,
                references: 1,
                held: true,
            })
        }
    }
    async run<T>(
        lane: WorkLane,
        work: () => Promise<T>,
        signal?: AbortSignal,
        hooks?: SuspensionHooks,
        borrowParent = true
    ): Promise<T> {
        const parent = this.context.getStore()?.lease
        const inherited =
            borrowParent &&
            lane !== "control" &&
            parent?.held &&
            parent.references > 0
                ? parent
                : undefined
        if (signal?.aborted) throw new WorkAdmissionError()
        const lease = inherited ?? (await this.acquire(lane, signal))
        if (signal?.aborted) {
            if (!inherited) this.release(lease)
            throw new WorkAdmissionError()
        }
        if (inherited) lease.references++
        const frame: WorkContext = { lease, hooks }
        try {
            return await this.context.run(frame, work)
        } finally {
            if (frame.lease) this.release(frame.lease)
        }
    }
    /** Human waits must not occupy an execution slot. The continuation reacquires
     * capacity; already-admitted sibling work retains its own reference.
     */
    async suspend<T>(wait: () => Promise<T>): Promise<T> {
        const frame = this.context.getStore()
        const lease = frame?.lease
        if (!frame || !lease?.held) return wait()
        const lane = lease.lane
        frame.hooks?.pause()
        this.release(lease)
        frame.lease = undefined
        let result: { ok: true; value: T } | { ok: false; error: unknown }
        try {
            result = { ok: true, value: await this.context.exit(wait) }
        } catch (error) {
            result = { ok: false, error }
        }
        await frame.hooks?.resume()
        const resumed = await this.acquire(lane)
        // Outstanding child I/O keeps the original lease. This continuation
        // owns a new lease, released by its enclosing run's finally.
        frame.lease = resumed
        if (!result.ok) throw result.error
        return result.value
    }
    drain(): Promise<void> {
        if (
            !this.waiting.length &&
            Object.values(this.active).every((n) => n === 0)
        )
            return Promise.resolve()
        return new Promise((resolve) => this.idle.add(resolve))
    }
    currentLane() {
        return this.context.getStore()?.lease?.lane
    }
    snapshot() {
        return { active: { ...this.active }, waiting: this.waiting.length }
    }
}
export const botWorkBudget = new WorkBudget()

const humanWaits = new Set<() => void>()
export function stopHumanWaits() {
    for (const cancel of humanWaits) cancel()
    humanWaits.clear()
}
export function awaitHumanInput<T>(wait: () => Promise<T>): Promise<T> {
    return botWorkBudget.suspend(
        () =>
            new Promise<T>((resolve, reject) => {
                const cancel = () =>
                    reject(
                        new WorkAdmissionError(
                            "Bot stopped while waiting for input"
                        )
                    )
                humanWaits.add(cancel)
                try {
                    wait()
                        .then(resolve, reject)
                        .finally(() => humanWaits.delete(cancel))
                } catch (error) {
                    humanWaits.delete(cancel)
                    reject(error)
                }
            })
    )
}
