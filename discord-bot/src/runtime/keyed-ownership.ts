import { WorkQueue } from "./work-queue"

/** Commands retain every result; a resource stays owned until actual I/O settles.
 * All instances share the process budget and shutdown registry.
 */
export class KeyedOwnership {
    private readonly work = new WorkQueue({ concurrency: 4 })
    run<T>(key: string, work: () => Promise<T>): Promise<T> {
        return this.work.run(key, work)
    }
}

export const botResourceOwnership = new KeyedOwnership()
