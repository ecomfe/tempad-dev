import { createReadCheckpoint, withReadDeadline } from '../../read-deadline'

export class CodeDeadlineExceededError extends Error {
  constructor() {
    super('Code generation timed out. Retry with a smaller nodeId subtree.')
    this.name = 'CodeDeadlineExceededError'
  }
}

const codeTimeout = () => new CodeDeadlineExceededError()

export function createCodeCheckpoint(timeoutMs: number): () => void {
  return createReadCheckpoint(timeoutMs, codeTimeout)
}

export function withCodeDeadline<T>(
  timeoutMs: number,
  run: (signal: AbortSignal, checkpoint: () => void) => Promise<T>
): Promise<T> {
  return withReadDeadline(timeoutMs, codeTimeout, run)
}
