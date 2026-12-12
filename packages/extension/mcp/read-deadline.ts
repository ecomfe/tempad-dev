// Allow the page, broker and Hub to deliver the terminal result before the Hub times out.
export const READ_RESPONSE_RESERVE_MS = 3000

export function withNativeReadDeadline<T>(
  hubTimeoutMs: number,
  action: string,
  read: (checkpoint: () => void) => Promise<T>
): Promise<T> {
  return withReadDeadline(
    hubTimeoutMs - READ_RESPONSE_RESERVE_MS,
    () => new Error(`${action} timed out. Check the Figma tab and retry the read.`),
    (_, checkpoint) => read(checkpoint)
  )
}

export function createReadCheckpoint(
  timeoutMs: number,
  timeoutError: () => Error,
  signal?: AbortSignal
): () => void {
  const expiresAt = performance.now() + timeoutMs
  return () => {
    signal?.throwIfAborted()
    // Background tabs and synchronous native work can delay the timer.
    if (performance.now() >= expiresAt) throw timeoutError()
  }
}

export async function withReadDeadline<T>(
  timeoutMs: number,
  timeoutError: () => Error,
  run: (signal: AbortSignal, checkpoint: () => void) => Promise<T>
): Promise<T> {
  const controller = new AbortController()
  const checkpoint = createReadCheckpoint(timeoutMs, timeoutError, controller.signal)
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = timeoutError()
      controller.abort(error)
      reject(error)
    }, timeoutMs)
  })
  try {
    checkpoint()
    // Keep completed results even if final formatting ran past the deadline.
    return await Promise.race([run(controller.signal, checkpoint), timeout])
  } catch (error) {
    controller.abort(error)
    throw error
  } finally {
    clearTimeout(timer)
  }
}
