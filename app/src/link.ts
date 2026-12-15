// Every call to the glasses goes through one queue, with a time limit.
//
// Why: drawing, the mic and storage all share one Bluetooth link. Even's guidance is to wait for
// each call before starting the next (overlapping render and storage calls can drop the
// connection), and to cap each call at a few seconds (one bad hop can hang a call for ~30 s).
//
// Trade-off: a call that times out frees the queue, but the glasses may still finish it later,
// so the next call can briefly overlap it. That beats a frozen screen or a mic stuck open.

export class TimeoutError extends Error {}

export function withTimeout<T>(task: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(`${label} timed out after ${ms} ms`)), ms)
  })
  return Promise.race([task, limit]).finally(() => clearTimeout(timer))
}

/** Queue a call to the glasses: it starts when the previous one has finished, failed or timed out. */
export type Link = <T>(label: string, ms: number, task: () => Promise<T>) => Promise<T>

export function createLink(): Link {
  let tail: Promise<unknown> = Promise.resolve()
  return <T>(label: string, ms: number, task: () => Promise<T>) => {
    const run = tail.then(() => withTimeout(task(), ms, label))
    tail = run.catch(() => {})
    return run
  }
}

// Time limits per kind of call. Image tiles get the longest: Even quotes 0.5 to 2 s per frame.
export const LIMIT = {
  page: 8000,
  image: 5000,
  text: 3000,
  mic: 3000,
  storage: 3000,
  exit: 3000,
} as const
