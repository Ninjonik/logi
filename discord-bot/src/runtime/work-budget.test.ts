import { WorkBudget, WorkAdmissionError, type WorkLane } from "./work-budget"
import { WorkQueue } from "./work-queue"
import assert from "node:assert/strict"
import test from "node:test"

const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
const limits: Record<WorkLane, number> = {
    background: 1,
    interactive: 1,
    read: 1,
    realtime: 1,
    control: 1,
}
function held() {
    let resolve!: () => void
    const promise = new Promise<void>((done) => {
        resolve = done
    })
    return { promise, resolve }
}

test("shared capacity limits unrelated queues and reserves realtime and renewal capacity", async () => {
    const budget = new WorkBudget(limits),
        hold = held(),
        calls: string[] = []
    const a = new WorkQueue({ concurrency: 2, budget }),
        b = new WorkQueue({ concurrency: 2, budget })
    a.enqueue("a", async () => {
        calls.push("a")
        await hold.promise
    })
    b.enqueue("b", async () => {
        calls.push("b")
    })
    await tick()
    await budget.run("realtime", async () => {
        calls.push("card")
    })
    await budget.run("control", async () => {
        calls.push("renew")
    })
    assert.deepEqual(calls, ["a", "card", "renew"])
    hold.resolve()
    await Promise.all([a.drain(), b.drain()])
    assert.deepEqual(calls, ["a", "card", "renew", "b"])
    await Promise.all([a.stop(), b.stop()])
})

test("nested awaited commands yield admission without deadlocking saturated pools", async () => {
    const budget = new WorkBudget(limits)
    const outer = new WorkQueue({ concurrency: 1, budget }),
        inner = new WorkQueue({ concurrency: 1, budget })
    const value = await outer.run("parent", () =>
        inner.run("child", async () => 42)
    )
    assert.equal(value, 42)
    await Promise.all([outer.stop(), inner.stop()])
    assert.equal(budget.snapshot().active.background, 0)
})

test("detached refreshes cannot borrow an interaction's reserved permit", async () => {
    const budget = new WorkBudget(limits),
        hold = held(),
        root = held()
    const background = budget.run("background", () => hold.promise)
    await tick()
    const refresh = new WorkQueue({ concurrency: 1, budget })
    let ran = false
    const interactive = budget.run("interactive", async () => {
        refresh.enqueue("refresh", async () => {
            ran = true
        })
        await root.promise
    })
    await tick()
    assert.equal(ran, false)
    root.resolve()
    await interactive
    hold.resolve()
    await background
    await refresh.drain()
    assert.equal(ran, true)
    await refresh.stop()
})

test("human waits release local and shared capacity without releasing their resource ownership", async () => {
    const budget = new WorkBudget(limits),
        human = held(),
        unrelated = held()
    const queue = new WorkQueue({ concurrency: 1, budget })
    const calls: string[] = []
    const first = queue.run("form", async () => {
        calls.push("wait")
        await budget.suspend(() => human.promise)
        calls.push("resume")
    })
    await tick()
    const duplicate = queue.run("form", async () => {
        calls.push("same-resource")
    })
    const other = queue.run("other", async () => {
        calls.push("other")
        await unrelated.promise
    })
    await tick()
    assert.deepEqual(calls, ["wait", "other"])
    human.resolve()
    await tick()
    assert.deepEqual(
        calls,
        ["wait", "other"],
        "continuation must reacquire capacity"
    )
    unrelated.resolve()
    await Promise.all([first, other, duplicate])
    assert.deepEqual(calls, ["wait", "other", "resume", "same-resource"])
    await queue.stop()
})

test("stop cancels waiting admissions before claims but drains started IO", async () => {
    const budget = new WorkBudget(limits),
        hold = held()
    const active = budget.run("background", () => hold.promise)
    const queue = new WorkQueue({ concurrency: 1, budget })
    let claimed = false
    const refused = assert.rejects(
        queue.run("pending", async () => {
            claimed = true
        }),
        WorkAdmissionError
    )
    await tick()
    await queue.stop()
    await refused
    assert.equal(claimed, false)
    hold.resolve()
    await active
    assert.equal(budget.snapshot().waiting, 0)
})

test("queued commands retain every result and FIFO order even across priority changes", async () => {
    const queue = new WorkQueue({ concurrency: 1 }),
        hold = held()
    const values: number[] = []
    const a = queue.run("resource", async () => {
        await hold.promise
        values.push(1)
        return 1
    })
    const b = queue.run("resource", async () => {
        values.push(2)
        return 2
    })
    const c = queue.run(
        "resource",
        async () => {
            values.push(3)
            return 3
        },
        1
    )
    hold.resolve()
    assert.deepEqual(await Promise.all([a, b, c]), [1, 2, 3])
    assert.deepEqual(values, [1, 2, 3])
    await queue.stop()
})

test("timing out a caller does not release the permit held by its real IO", async () => {
    const budget = new WorkBudget(limits),
        io = held(),
        started = held()
    let nextRan = false
    const root = budget.run("background", async () => {
        void budget.run("background", async () => {
            started.resolve()
            await io.promise
        })
        await started.promise
        // This is the caller's timeout path; the underlying operation is still active.
    })
    await root
    const next = budget.run("background", async () => {
        nextRan = true
    })
    await tick()
    assert.equal(nextRan, false)
    io.resolve()
    await next
    assert.equal(nextRan, true)
})

test("a resumed human wait retains independent child IO ownership", async () => {
    const budget = new WorkBudget({ ...limits, interactive: 2 }),
        human = held(),
        io = held(),
        started = held()
    const job = budget.run("interactive", async () => {
        void budget.run("interactive", async () => {
            started.resolve()
            await io.promise
        })
        await started.promise
        await budget.suspend(() => human.promise)
    })
    await tick()
    human.resolve()
    await job
    assert.equal(budget.snapshot().active.interactive, 1)
    io.resolve()
    await tick()
    assert.equal(budget.snapshot().active.interactive, 0)
})

test("awaited work progresses behind an already queued refresh even when the parent saturates the budget", async () => {
    const budget = new WorkBudget(limits)
    const outer = new WorkQueue({ concurrency: 1, budget }),
        inner = new WorkQueue({ concurrency: 1, budget })
    const calls: string[] = []
    await outer.run("parent", async () => {
        inner.enqueue(
            "refresh",
            async () => {
                calls.push("refresh")
            },
            "resource"
        )
        await inner.run("resource", async () => {
            calls.push("command")
        })
    })
    assert.deepEqual(calls, ["refresh", "command"])
    await Promise.all([outer.stop(), inner.stop()])
})

test("recursive acquisition of the same queue resource fails rather than deadlocking", async () => {
    const queue = new WorkQueue({ concurrency: 1 })
    await assert.rejects(
        queue.run("resource", () => queue.run("resource", async () => {})),
        /cannot reacquire/
    )
    await queue.stop()
})

test("resumed work reacquires the local slot before continuing", async () => {
    const budget = new WorkBudget({ ...limits, background: 3 })
    const queue = new WorkQueue({ concurrency: 1, budget })
    const waiting = held(),
        busy = held(),
        calls: string[] = []
    const first = queue.run("form", async () => {
        await budget.suspend(() => waiting.promise)
        calls.push("resumed")
    })
    await tick()
    const second = queue.run("other", async () => {
        calls.push("busy")
        await busy.promise
    })
    await tick()
    waiting.resolve()
    await tick()
    assert.deepEqual(calls, ["busy"])
    assert.equal(queue.snapshot().active, 1)
    busy.resolve()
    await Promise.all([first, second])
    assert.deepEqual(calls, ["busy", "resumed"])
    await queue.stop()
})

test("detached continuations do not inherit expired resource ownership", async () => {
    const budget = new WorkBudget(limits)
    const queue = new WorkQueue({ concurrency: 1, budget })
    const release = held()
    let later!: Promise<number>
    await queue.run("resource", async () => {
        later = release.promise.then(() => queue.run("resource", async () => 7))
    })
    release.resolve()
    assert.equal(await later, 7)
    await queue.stop()
})
