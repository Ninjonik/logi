import { KeyedOwnership } from "./keyed-ownership"
import assert from "node:assert/strict"
import test from "node:test"

function held() {
    let release!: () => void
    const promise = new Promise<void>((resolve) => {
        release = resolve
    })
    return { promise, release }
}
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))

test("same resource waits for the actual owner while unrelated events progress and queued reads see current data", async () => {
    const ownership = new KeyedOwnership(),
        first = held()
    let revision = 1
    const writes: number[] = []
    const background = ownership.run("event", async () => {
        await first.promise
        writes.push(revision)
    })
    const interactive = ownership.run("event", async () => {
        writes.push(revision)
    })
    let other = false
    await ownership.run("other", async () => {
        other = true
    })
    await tick()
    assert.equal(other, true)
    assert.deepEqual(writes, [])
    revision = 2
    first.release()
    await Promise.all([background, interactive])
    assert.deepEqual(writes, [2, 2])
})

test("failed message ownership releases the key without poisoning the next writer", async () => {
    const ownership = new KeyedOwnership()
    const failed = ownership.run("event", async () => {
        throw Error("Discord refused")
    })
    let updated = false
    const next = ownership.run("event", async () => {
        updated = true
    })
    await assert.rejects(failed, /Discord refused/)
    await next
    assert.equal(updated, true)
})
