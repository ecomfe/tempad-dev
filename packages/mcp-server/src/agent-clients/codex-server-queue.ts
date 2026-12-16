import { stat } from 'node:fs/promises'
import { join } from 'node:path'

export type CodexServerQueueState = { hasMessages: boolean } | null

/** The queue store alone cannot distinguish a Desktop conversation from a CLI thread. */
export async function isDesktopThread(conversationId: string, home: string): Promise<boolean> {
  try {
    const { DatabaseSync } = await import('node:sqlite')
    const database = new DatabaseSync(join(home, 'state_5.sqlite'), { readOnly: true })
    try {
      return !!database
        .prepare(
          "SELECT 1 FROM threads WHERE id = ? AND originator = 'Codex Desktop' AND archived = 0"
        )
        .get(conversationId)
    } finally {
      database.close()
    }
  } catch {
    // A missing database or an unknown schema is not evidence of a desktop conversation.
    return false
  }
}

/** A missing database identifies an older store; an unreadable store is never empty. */
export async function readCodexServerQueue(
  conversationId: string,
  home: string
): Promise<CodexServerQueueState> {
  const path = join(home, 'queue_1.sqlite')
  try {
    try {
      await stat(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
    // Load lazily: older supported Node releases may not expose node:sqlite. Do not
    // create a database, copy it without its WAL, or bypass the host with SQL writes.
    const { DatabaseSync } = await import('node:sqlite')
    const database = new DatabaseSync(path, { readOnly: true })
    try {
      database.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 250')
      const row = database
        .prepare('SELECT 1 AS queued FROM queued_items WHERE thread_id = ? LIMIT 1')
        .get(conversationId)
      return { hasMessages: row !== undefined }
    } finally {
      database.close()
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ERR_UNKNOWN_BUILTIN_MODULE')
      throw new Error(
        'This Codex server queue requires node:sqlite. Use Node 22.13 or later in a supported Node release line. Comments remain saved.',
        { cause: error }
      )
    throw new Error('The Codex server queue could not be checked. Comments remain saved.', {
      cause: error
    })
  }
}
