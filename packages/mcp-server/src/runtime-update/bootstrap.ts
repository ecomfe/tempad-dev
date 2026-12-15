import { ResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { setTimeout as delay } from 'node:timers/promises'
import lockfile from 'proper-lockfile'

import { writeDurableJson } from '../durable-json'
import { startPrototypeEdge } from '../runtime-prototype/edge'
import {
  connectSocket,
  hubSocketPath,
  supervisorConnection,
  unavailableSocket
} from '../runtime-prototype/processes'
import { ControlPeer, RECOVER_MS, SocketTransport } from '../runtime-prototype/protocol'
import { ConfigSchema, readPrivateJson, type PrototypeConfig } from '../runtime-prototype/state'
import {
  ASSET_DIR,
  HUB_LOCK_PATH,
  HUB_LOCK_STALE_MS,
  LOCK_PATH,
  LOG_DIR,
  RUNTIME_DIR,
  RUNTIME_PROFILE,
  SOCK_PATH,
  endLogging,
  ensureFile,
  resolveStateDir
} from '../shared'
import { finishStartup, startupPhase } from '../startup-log'
import { retainBundledPackage } from './artifact'
import { privateDirectory } from './cache'
import { migrateRuntime, prepareManagedEdge } from './cold-start'
import { MANIFEST_PATH, ManifestSchema, VersionSchema } from './manifest'
import { sha256 } from './package'

export function updateIntent(
  args: string[],
  checkout: boolean,
  defaultPolicy: 'stable' | 'off' = 'off'
) {
  const flags = args.filter((arg) => arg.startsWith('--runtime-updates'))
  if (
    flags.length > 1 ||
    flags.some(
      (flag) => !['stable', 'off', 'pinned'].some((value) => flag === `--runtime-updates=${value}`)
    )
  )
    throw new Error('Use one --runtime-updates=stable, off or pinned option.')
  const command = args.find((arg) =>
    [
      '--check-runtime-update',
      '--update-runtime',
      '--runtime-update-status',
      '--migrate-runtime'
    ].includes(arg)
  )
  if (checkout && (command || flags.length))
    throw new Error('Checkout runtimes cannot enroll, check or download release updates.')
  return {
    command,
    policy:
      flags[0] === '--runtime-updates=stable'
        ? ('stable' as const)
        : flags[0] === '--runtime-updates=pinned'
          ? ('pinned' as const)
          : flags[0] === '--runtime-updates=off'
            ? ('off' as const)
            : defaultPolicy
  }
}

async function acquireEnrollmentLock() {
  // The owner may still be flushing its verified package. Give contenders the
  // startup recovery budget while preserving the owner's ordinary heartbeat.
  const deadline = performance.now() + RECOVER_MS
  for (;;) {
    try {
      return await lockfile.lock(LOCK_PATH, { retries: 0, stale: 10_000 })
    } catch (error) {
      const remaining = deadline - performance.now()
      if ((error as NodeJS.ErrnoException).code !== 'ELOCKED' || remaining <= 0) throw error
      await delay(Math.min(250, remaining))
    }
  }
}

async function confirmUpdate(version: string, identity: string) {
  const input = createInterface({ input: process.stdin, output: process.stdout })
  try {
    const answer = await input.question(
      `Activate ${version} (${identity})? Type "update ${version}": `
    )
    if (answer !== `update ${version}`) throw new Error('Runtime activation cancelled.')
  } finally {
    input.close()
  }
}

/** Enrollment changes policy, never the release namespace or the task/asset store. */
// Windows hands some processes TEMP as an 8.3 short name (C:\Users\ABCDEF~1) and others the
// long name, so one directory reaches here spelled two ways. realpathSync.native expands both
// to the same path; a directory that cannot be resolved keeps its spelling.
function sameDirectory(saved: string, current: string) {
  if (saved === current) return true
  const resolve = (path: string) => {
    try {
      return realpathSync.native(path)
    } catch {
      return path
    }
  }
  return resolve(saved) === resolve(current)
}

export async function maybeManagedRuntime(args: string[], packageDir: string): Promise<boolean> {
  const manifestPath = join(packageDir, MANIFEST_PATH)
  const intent = updateIntent(
    args,
    RUNTIME_PROFILE.kind === 'checkout',
    existsSync(manifestPath) ? 'stable' : 'off'
  )
  if (RUNTIME_PROFILE.kind === 'checkout') return false
  if (
    (intent.command === '--update-runtime' || intent.command === '--migrate-runtime') &&
    (!process.stdin.isTTY || !process.stdout.isTTY)
  )
    throw new Error(
      'Runtime activation requires interactive confirmation of the exact staged artifact.'
    )
  if (args.includes('--recover-task-storage')) return false
  const root = join(resolveStateDir(), 'runtime')
  const path = join(root, 'prototype.json')
  if (!existsSync(path) && intent.command === '--runtime-update-status') {
    process.stdout.write(JSON.stringify({ managed: false, automaticActivation: false }) + '\n')
    finishStartup('ready')
    process.stdin.destroy()
    endLogging()
    return true
  }
  if (!existsSync(path)) {
    if (intent.command === '--migrate-runtime')
      throw new Error('No managed runtime exists to migrate.')
    if (args.includes('--runtime-status') || args.includes('--resolve-runtime-block')) return false
    if (args.includes('--recover-runtime')) throw new Error('No managed runtime exists to recover.')
  }
  if (!existsSync(path) && intent.policy === 'off' && !intent.command) return false
  if (!existsSync(manifestPath))
    throw new Error(
      'This build is not a verified release. Use a checkout profile for development; no online fallback is allowed.'
    )
  const bytes = readFileSync(manifestPath)
  const installed = ManifestSchema.parse(JSON.parse(bytes.toString('utf8')))
  const manifestHash = sha256(bytes)
  privateDirectory(root)
  let saved = readPrivateJson(path, ConfigSchema)
  if (!saved) {
    ensureFile(LOCK_PATH)
    const unlock = await startupPhase('enrollment-lock', acquireEnrollmentLock)
    try {
      saved = readPrivateJson(path, ConfigSchema)
      if (!saved) {
        let legacy
        try {
          legacy = await connectSocket(SOCK_PATH)
        } catch (error) {
          if (
            ['EPIPEUNPROTECTED', 'EPIPEUNTRUSTED'].includes(
              (error as NodeJS.ErrnoException).code ?? ''
            )
          )
            throw new Error(
              `An existing Windows Hub could not be verified. Close/restart all TemPad MCP connections once to replace a legacy Hub; runtime enrollment was not started. ${String(error)}`,
              { cause: error }
            )
          if (!unavailableSocket(error)) throw error
        }
        if (legacy) {
          legacy.destroy()
          if (intent.policy === 'stable' && !intent.command) {
            process.stderr.write(
              'TemPad: using the existing Hub. Automatic updates will start after all TemPad MCP clients restart once.\n'
            )
            return false
          }
          throw new Error(
            'A legacy Hub is running. Close/restart all TemPad MCP connections once to enroll; it will not be terminated automatically.'
          )
        }
        if (
          existsSync(HUB_LOCK_PATH) &&
          (await lockfile.check(HUB_LOCK_PATH, { stale: HUB_LOCK_STALE_MS }))
        )
          throw new Error('The prior Hub still owns its writer lease; wait before enrolling.')
        const artifact = await retainBundledPackage(packageDir, join(root, 'cache'))
        saved = ConfigSchema.parse({
          version: 1,
          entry: artifact.entry,
          bundle: artifact.bundle,
          secret: randomUUID(),
          release: artifact.release,
          directories: {
            runtime: RUNTIME_DIR,
            state: resolveStateDir(),
            assets: ASSET_DIR,
            log: LOG_DIR
          }
        })
        writeDurableJson(path, saved)
      }
    } finally {
      await unlock()
    }
  }
  if (
    !saved.release ||
    !saved.directories ||
    !sameDirectory(saved.directories.runtime, RUNTIME_DIR) ||
    !sameDirectory(saved.directories.state, resolveStateDir()) ||
    !sameDirectory(saved.directories.assets, ASSET_DIR)
  )
    throw new Error(
      'Managed runtime directories differ from this launch. Keep one release namespace; stop its clients before changing directory overrides.'
    )
  let config: PrototypeConfig = { ...saved, root }
  const command =
    intent.command ??
    args.find((arg) =>
      ['--runtime-status', '--resolve-runtime-block', '--recover-runtime'].includes(arg)
    )
  if (command) {
    const version =
      command === '--update-runtime' || command === '--migrate-runtime'
        ? VersionSchema.parse(args[args.indexOf(command) + 1])
        : 'latest'
    if (command === '--migrate-runtime')
      config = await migrateRuntime(config, packageDir, installed, version, confirmUpdate)
    const peer = new ControlPeer()
    try {
      await peer.connect(
        new SocketTransport(await supervisorConnection(config, AbortSignal.timeout(90_000)))
      )
      const request = (method: string, params?: Record<string, unknown>) =>
        peer.request({ method, ...(params ? { params } : {}) }, ResultSchema, { timeout: 500_000 })
      if (command === '--runtime-status' || command === '--resolve-runtime-block') {
        const { runRuntimeRecovery } = await import('../runtime-recovery')
        await runRuntimeRecovery(
          args.filter((arg) => !arg.startsWith('--runtime-updates=')),
          () => connectSocket(hubSocketPath(root, config.directories?.runtime))
        )
        if (command === '--runtime-status')
          process.stdout.write(
            JSON.stringify(await request('tempad/runtime-status'), null, 2) + '\n'
          )
      } else if (command === '--recover-runtime') {
        process.stdout.write(
          JSON.stringify(await request('tempad/runtime-recover'), null, 2) + '\n'
        )
      } else if (command === '--runtime-update-status' || command === '--migrate-runtime') {
        const status = await request('tempad/runtime-status')
        process.stdout.write(JSON.stringify(status, null, 2) + '\n')
        if (
          command === '--migrate-runtime' &&
          (status.phase !== 'committed' ||
            (status.active as { version?: string })?.version !== version)
        )
          throw new Error(
            `Runtime migration did not commit ${version}: ${status.failure ?? 'verify runtime status'}.`
          )
      } else {
        const checked = await request('tempad/runtime-check', { version })
        process.stdout.write(JSON.stringify(checked, null, 2) + '\n')
        if (command === '--update-runtime') {
          const candidate = (
            checked as { candidate?: { version?: string; release?: { integrity?: string } } }
          ).candidate
          if (candidate?.version !== version || !candidate.release?.integrity)
            throw new Error('The requested release is not staged.')
          await confirmUpdate(version, candidate.release.integrity)
          process.stdout.write(
            JSON.stringify(
              await request('tempad/runtime-activate', {
                version,
                integrity: candidate.release.integrity
              }),
              null,
              2
            ) + '\n'
          )
        }
      }
      finishStartup('ready')
    } finally {
      await peer.close()
      process.stdin.destroy()
      endLogging()
    }
  } else {
    const updates = { policy: intent.policy, manifestHash }
    const prepared = await startupPhase('prepare-edge', () =>
      prepareManagedEdge(config, packageDir, { ...updates, manifest: installed })
    )
    try {
      await startPrototypeEdge(prepared.config, { ...updates, version: installed.packageVersion })
    } finally {
      prepared.close()
    }
  }
  return true
}
