import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { access, readFile, realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, normalize, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isDeepStrictEqual, promisify } from 'node:util'

import {
  resolveRuntimeProfile,
  runtimeDirectories
} from '../../../agent-plugin/src/clients/shared/runtime-profile.mjs'
import {
  nativeFixtureHubEntry,
  nativeFixtureServer,
  readNativeRuntimeFixture
} from '../../../scripts/native-runtime-fixture.mjs'

const execFileAsync = promisify(execFile)
const defaultRepoRoot = fileURLToPath(new URL('../../../', import.meta.url))
const defaultCodexAppPath = '/Applications/ChatGPT.app'
const tempadPluginName = 'tempad-dev-dev'
const tempadPluginId = `${tempadPluginName}@${tempadPluginName}`
const monthIndexes = new Map(
  ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'].map(
    (month, index) => [month, index]
  )
)

export interface RuntimeProcess {
  command: string
  executable: string | null
  pid: number
  ppid: number
  startedAtMs: number
}

interface RuntimePaths {
  cli: string
  hub: string
  managed?: boolean
}

interface EnabledPlugin {
  id: string
  path: string
  version: string
}

interface PreflightIssue {
  code: string
  message: string
}

interface AuthoringPreflightArguments {
  appPath?: string
  checkout: string
}

interface RuntimeConfiguration {
  generatedVersion: string
  hubRuntimeIdentityPath: string
  paths: RuntimePaths
}

interface ActiveExtensionRuntimeIdentity {
  connectedAt: string
  fingerprint: string | null
  id: string
  version: string | null
}

interface HubRuntimeIdentitySnapshot {
  activeExtension: ActiveExtensionRuntimeIdentity | null
  processId: number
  runtimeFingerprint: string | null
}

export interface AuthoringPreflightResult {
  valid: boolean
  checkedAt: string
  checkout: string
  runtime: {
    cli: {
      bundle: string
      bundleModifiedAt: string
      processes: Array<{ pid: number; startedAt: string }>
    }
    hub: {
      bundle: string
      bundleModifiedAt: string
      bundleFingerprint: string
      processFingerprint: string | null
      matchesBundle: boolean | null
      processes: Array<{ pid: number; startedAt: string }>
    }
    extension: {
      checkoutFingerprint: string
      identityFile: string
      hubProcessId: number | null
      active: ActiveExtensionRuntimeIdentity | null
    }
  }
  plugin: {
    codexExecutable: string
    generatedVersion: string
    installedVersion: string | null
    installedPath: string | null
  }
  issues: PreflightIssue[]
}

function fail(message: string): never {
  throw new Error(message)
}

function usage(): string {
  return [
    'Verify the live authoring runtime before page creation:',
    '',
    '  pnpm agent-eval:preflight [--checkout <path>] [--app-path <path>]',
    '',
    'Options:',
    '  --checkout <path>  TemPad checkout (default: current repository)',
    '  --app-path <path>  Codex host app (default: CODEX_APP_PATH or /Applications/ChatGPT.app)',
    '  --help             Show this help'
  ].join('\n')
}

function parseArguments(argv: string[]): AuthoringPreflightArguments | null {
  if (argv.includes('--help')) return null
  let appPath = process.env.CODEX_APP_PATH ?? defaultCodexAppPath
  let checkout = defaultRepoRoot

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (!argument) continue
    if (argument !== '--checkout' && argument !== '--app-path') {
      fail(`Unknown option: ${argument}\n\n${usage()}`)
    }
    const value = argv[index + 1]
    if (!value || value.startsWith('--')) fail(`Missing value for ${argument}.`)
    index += 1
    if (argument === '--checkout') checkout = normalize(resolve(value))
    if (argument === '--app-path') appPath = normalize(resolve(value))
  }

  return { appPath, checkout }
}

function objectValue(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail(`${label} must be an object.`)
  }
  return value as Record<string, unknown>
}

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, 'utf8')) as unknown
}

async function readOptionalJson(path: string): Promise<unknown> {
  try {
    return await readJson(path)
  } catch {
    return null
  }
}

async function readOptionalText(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return null
  }
}

function isSha256(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

export function extractDevelopmentBundleFingerprint(source: string): string | null {
  const fingerprints = new Set(
    [...source.matchAll(/\b(?:const|let|var)\s+runtimeFingerprint\s*=\s*['"]([a-f0-9]{64})['"]/g)]
      .map((match) => match[1])
      .filter((value): value is string => value !== undefined)
  )
  return fingerprints.size === 1 ? ([...fingerprints][0] ?? null) : null
}

function parseHubRuntimeIdentitySnapshot(value: unknown): HubRuntimeIdentitySnapshot | null {
  if (!value || typeof value !== 'object') return null
  const candidate = value as Record<string, unknown>
  if (!Number.isInteger(candidate.processId) || !Object.hasOwn(candidate, 'activeExtension')) {
    return null
  }
  const runtimeFingerprint = isSha256(candidate.runtimeFingerprint)
    ? candidate.runtimeFingerprint
    : null
  if (candidate.activeExtension === null) {
    return {
      activeExtension: null,
      processId: candidate.processId as number,
      runtimeFingerprint
    }
  }
  if (!candidate.activeExtension || typeof candidate.activeExtension !== 'object') return null
  const active = candidate.activeExtension as Record<string, unknown>
  if (
    typeof active.id !== 'string' ||
    typeof active.connectedAt !== 'string' ||
    !Number.isFinite(Date.parse(active.connectedAt)) ||
    (active.version !== null && typeof active.version !== 'string') ||
    (active.fingerprint !== null && !isSha256(active.fingerprint))
  ) {
    return null
  }
  return {
    activeExtension: active as unknown as ActiveExtensionRuntimeIdentity,
    processId: candidate.processId as number,
    runtimeFingerprint
  }
}

export function evaluateActiveExtensionRuntime(
  expectedFingerprint: string,
  hubProcesses: RuntimeProcess[],
  identityInput: unknown,
  developmentBundleFingerprint: string | null = null
): {
  activeExtension: ActiveExtensionRuntimeIdentity | null
  hubProcessId: number | null
  hubRuntimeFingerprint: string | null
  issues: PreflightIssue[]
} {
  const issues: PreflightIssue[] = []
  const identity = parseHubRuntimeIdentitySnapshot(identityInput)
  if (!identity) {
    issues.push({
      code: 'RUNTIME_IDENTITY_RECORD_MISSING',
      message:
        'The active Hub did not publish a readable active-extension runtime record. Refresh the MCP runtime before dispatch.'
    })
    return { activeExtension: null, hubProcessId: null, hubRuntimeFingerprint: null, issues }
  }
  const identityMatchesProcess = hubProcesses.some(({ pid }) => pid === identity.processId)
  if (!identityMatchesProcess) {
    issues.push({
      code: 'RUNTIME_IDENTITY_RECORD_STALE',
      message: `The runtime identity record belongs to Hub PID ${String(identity.processId)}, not the exact-checkout Hub selected by preflight.`
    })
  }
  if (!identity.activeExtension) {
    issues.push({
      code: 'RUNTIME_EXTENSION_INACTIVE',
      message:
        'The Hub has no active extension connection. Activate the intended Figma file and repeat preflight before page creation.'
    })
  } else if (!identity.activeExtension.fingerprint) {
    issues.push({
      code: 'RUNTIME_EXTENSION_IDENTITY_MISSING',
      message:
        'The active extension has not published a runtime fingerprint. Reload the browser extension and Figma tab before dispatch.'
    })
  } else if (identity.activeExtension.fingerprint !== expectedFingerprint) {
    if (identity.activeExtension.fingerprint === developmentBundleFingerprint) {
      issues.push({
        code: 'RUNTIME_DEVELOPMENT_BUNDLE_STALE',
        message: `The active extension matches the stale development bundle fingerprint ${developmentBundleFingerprint}, while the current checkout fingerprint is ${expectedFingerprint}. Stop duplicate development watchers, clean and rebuild the development extension, and confirm its bundle fingerprint before reloading the browser extension and Figma tab.`
      })
    } else {
      issues.push({
        code: 'RUNTIME_EXTENSION_FINGERPRINT_MISMATCH',
        message:
          developmentBundleFingerprint === expectedFingerprint
            ? `The active extension fingerprint ${identity.activeExtension.fingerprint} differs from the current checkout fingerprint ${expectedFingerprint}; the development bundle is current. Reload the browser extension and Figma tab before dispatch.`
            : `The active extension fingerprint ${identity.activeExtension.fingerprint} differs from the current checkout fingerprint ${expectedFingerprint}. Rebuild/reload the browser extension and Figma tab before dispatch.`
      })
    }
  }
  return {
    activeExtension: identity.activeExtension,
    hubProcessId: identity.processId,
    hubRuntimeFingerprint: identityMatchesProcess ? identity.runtimeFingerprint : null,
    issues
  }
}

function argumentPattern(value: string): string {
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return `(?:${escaped}|"${escaped}"|'${escaped}')`
}

/** Generated CLI and Hub launches put the entry immediately after the Node executable. */
export function processRunsRuntimeEntry(process: RuntimeProcess, entry: string): boolean {
  if (!process.executable || !['node', 'nodejs'].includes(basename(process.executable))) {
    return false
  }
  const executable = [process.executable, basename(process.executable)]
    .map(argumentPattern)
    .join('|')
  return new RegExp(`^(?:${executable})\\s+${argumentPattern(entry)}(?=$|\\s)`).test(
    process.command
  )
}

function parseProcessRows(output: string): Omit<RuntimeProcess, 'executable'>[] {
  return output
    .split('\n')
    .map((line): Omit<RuntimeProcess, 'executable'> | null => {
      const match = line.match(
        /^\s*(\d+)\s+(\d+)\s+\S+\s+(\S+)\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})\s+(.*)$/
      )
      if (!match) return null
      const [, pid, ppid, month, day, hour, minute, second, year, command] = match
      const monthIndex = month ? monthIndexes.get(month) : undefined
      if (
        !pid ||
        !ppid ||
        monthIndex === undefined ||
        !day ||
        !hour ||
        !minute ||
        !second ||
        !year ||
        !command
      ) {
        return null
      }
      const startedAtMs = new Date(
        Number(year),
        monthIndex,
        Number(day),
        Number(hour),
        Number(minute),
        Number(second)
      ).getTime()
      if (!Number.isFinite(startedAtMs)) return null
      return { command: command.trim(), pid: Number(pid), ppid: Number(ppid), startedAtMs }
    })
    .filter((process): process is Omit<RuntimeProcess, 'executable'> => process !== null)
}

export function parseProcessTable(output: string, executableOutput: string): RuntimeProcess[] {
  const executables = new Map(parseProcessRows(executableOutput).map((entry) => [entry.pid, entry]))
  return parseProcessRows(output).map((process) => {
    const executable = executables.get(process.pid)
    return {
      ...process,
      executable:
        executable?.ppid === process.ppid && executable.startedAtMs === process.startedAtMs
          ? executable.command
          : null
    }
  })
}

export function evaluateRuntimeProcesses(
  paths: RuntimePaths,
  processes: RuntimeProcess[]
): {
  cli: RuntimeProcess[]
  hub: RuntimeProcess[]
  issues: PreflightIssue[]
} {
  const cli = processes.filter((process) => processRunsRuntimeEntry(process, paths.cli))
  const hub = processes.filter(
    (process) =>
      processRunsRuntimeEntry(process, paths.hub) &&
      (!paths.managed || /\s--role hub(?:\s|$)/.test(process.command))
  )
  const issues: PreflightIssue[] = []

  if (cli.length === 0 && hub.length === 0) {
    issues.push({
      code: 'RUNTIME_ABSENT',
      message:
        'No exact-checkout TemPad CLI or Hub process is running. Repair or reinstall the plugin before creating an evaluation page.'
    })
  } else if (cli.length === 0 || hub.length === 0) {
    issues.push({
      code: 'RUNTIME_PARTIAL',
      message: `The exact-checkout runtime is partial: CLI=${String(cli.length)}, Hub=${String(hub.length)}. Repair or reinstall it before dispatch.`
    })
  }

  if (hub.length > 1) {
    issues.push({
      code: 'RUNTIME_MULTIPLE_HUBS',
      message: `Found ${String(hub.length)} exact-checkout Hub processes; require exactly one unambiguous Hub before dispatch.`
    })
  }

  return { cli, hub, issues }
}

export function parseEnabledPlugins(output: string): EnabledPlugin[] {
  return output
    .split('\n')
    .map((line): EnabledPlugin | null => {
      const match = line.match(/^\s*(\S+@\S+)\s+installed,\s+enabled\s+(\S+)\s+(.+?)\s*$/)
      if (!match) return null
      const [, id, version, path] = match
      return id && version && path ? { id, path, version } : null
    })
    .filter((plugin): plugin is EnabledPlugin => plugin !== null)
}

export function evaluateTempadPluginIdentity(
  generatedVersion: string,
  plugins: EnabledPlugin[]
): { installed: EnabledPlugin | null; issues: PreflightIssue[] } {
  const matches = plugins.filter(({ id }) => id === tempadPluginId)
  const issues: PreflightIssue[] = []
  if (matches.length !== 1) {
    issues.push({
      code: 'TEMPAD_PLUGIN_NOT_ENABLED',
      message: `Expected exactly one enabled ${tempadPluginId} installation, found ${String(matches.length)}.`
    })
    return { installed: null, issues }
  }
  const installed = matches[0]!
  if (installed.version !== generatedVersion) {
    issues.push({
      code: 'TEMPAD_PLUGIN_VERSION_MISMATCH',
      message: `Generated TemPad cachebuster ${generatedVersion} differs from installed enabled version ${installed.version}. Replace the plugin before dispatch.`
    })
  }
  return { installed, issues }
}

async function resolveRuntimeConfiguration(checkout: string): Promise<RuntimeConfiguration> {
  const pluginRoot = join(checkout, '.dev/plugins/tempad-dev-dev')
  const manifestPath = join(pluginRoot, '.codex-plugin/plugin.json')
  const manifest = objectValue(await readJson(manifestPath), manifestPath)
  if (manifest.name !== tempadPluginName || typeof manifest.version !== 'string') {
    fail(`Unexpected generated plugin identity in ${manifestPath}.`)
  }

  const mcpPath = join(pluginRoot, '.mcp.json')
  const mcp = objectValue(await readJson(mcpPath), mcpPath)
  const servers = objectValue(mcp.mcpServers, `${mcpPath}#mcpServers`)
  const server = objectValue(servers[tempadPluginName], `${mcpPath}#mcpServers.${tempadPluginName}`)
  if (!Array.isArray(server.args) || typeof server.args[0] !== 'string') {
    fail(`Missing CLI entry in ${mcpPath}.`)
  }
  const cliArgument = server.args[0]
  const cli = normalize(isAbsolute(cliArgument) ? cliArgument : resolve(pluginRoot, cliArgument))
  const fixtureMarker = await readOptionalJson(join(pluginRoot, 'runtime-fixture.json'))
  if (fixtureMarker) {
    const marker = objectValue(fixtureMarker, 'Native runtime fixture marker')
    if (typeof marker.descriptor !== 'string') fail('Missing native fixture descriptor.')
    const fixture = readNativeRuntimeFixture(marker.descriptor, checkout)
    const expected = nativeFixtureServer(fixture, server.tool_timeout_sec)
    if (!isDeepStrictEqual(server, expected))
      fail('The generated native fixture MCP configuration differs from its descriptor.')
    return {
      generatedVersion: manifest.version,
      hubRuntimeIdentityPath: join(fixture.env.TEMPAD_MCP_RUNTIME_DIR, 'hub-runtime.json'),
      paths: { cli, hub: nativeFixtureHubEntry(fixture), managed: true }
    }
  }
  const expectedCli = resolve(checkout, 'packages/mcp-server/dist/cli.mjs')
  const sameCheckout =
    cli === expectedCli ||
    (await Promise.all([realpath(cli), realpath(expectedCli)])
      .then(([actual, expected]) => actual === expected)
      .catch(() => false))
  if (!sameCheckout) {
    fail(
      'Generated development plugin CLI does not belong to this checkout. Run pnpm agent-plugin:build before preflight.'
    )
  }
  const hub = join(dirname(cli), 'hub.mjs')
  const serverEnv = server.env === undefined ? {} : objectValue(server.env, `${mcpPath}#env`)
  const configuredRuntimeDir = serverEnv.TEMPAD_MCP_RUNTIME_DIR
  if (
    configuredRuntimeDir !== undefined &&
    (typeof configuredRuntimeDir !== 'string' ||
      (configuredRuntimeDir && !isAbsolute(configuredRuntimeDir)))
  ) {
    fail(`TEMPAD_MCP_RUNTIME_DIR in ${mcpPath} must be an absolute path.`)
  }
  if (typeof serverEnv.TEMPAD_MCP_DEV_CHECKOUT !== 'string')
    fail(`Missing checkout identity in ${mcpPath}. Run pnpm agent-plugin:build.`)
  const env = {
    ...process.env,
    TEMPAD_MCP_DEV_CHECKOUT: serverEnv.TEMPAD_MCP_DEV_CHECKOUT,
    ...(configuredRuntimeDir !== undefined ? { TEMPAD_MCP_RUNTIME_DIR: configuredRuntimeDir } : {})
  }
  const runtimeDir = runtimeDirectories(env, resolveRuntimeProfile(env, pathToFileURL(cli))).runtime
  await Promise.all([access(cli), access(hub)])
  return {
    generatedVersion: manifest.version,
    hubRuntimeIdentityPath: join(runtimeDir, 'hub-runtime.json'),
    paths: { cli, hub }
  }
}

async function resolveCheckoutExtensionFingerprint(checkout: string): Promise<string> {
  const modulePath = join(checkout, 'scripts/extension-runtime-fingerprint.mjs')
  const fingerprintModule = (await import(pathToFileURL(modulePath).href)) as {
    computeExtensionRuntimeFingerprint?: (root: string) => string
  }
  if (typeof fingerprintModule.computeExtensionRuntimeFingerprint !== 'function') {
    fail(`Invalid extension runtime fingerprint module: ${modulePath}`)
  }
  return fingerprintModule.computeExtensionRuntimeFingerprint(checkout)
}

export async function listRuntimeProcesses(
  platform: NodeJS.Platform = process.platform
): Promise<RuntimeProcess[]> {
  // Keep each free-form value last: command paths can contain spaces. Reject rows
  // whose parent or start time changed between the command and executable snapshots.
  const readTable = (field: string) =>
    execFileAsync('ps', ['-axww', '-o', `pid=,ppid=,lstart=,${field}=`], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: undefined, LC_TIME: 'C' },
      maxBuffer: 16 * 1024 * 1024
    })
  const [commands, executables] = await Promise.all([
    readTable('command'),
    readTable(platform === 'linux' ? 'exe' : 'comm')
  ])
  return parseProcessTable(commands.stdout, executables.stdout)
}

export function resolveCodexExecutable(
  appPath = process.env.CODEX_APP_PATH ?? defaultCodexAppPath,
  platform: NodeJS.Platform = process.platform,
  exists: (path: string) => boolean = existsSync
): string {
  if (platform !== 'darwin') return 'codex'
  const resources = join(normalize(resolve(appPath)), 'Contents/Resources')
  const candidates = [
    join(resources, 'codex-cli/CodexCLI.app/Contents/MacOS/codex'),
    join(resources, 'codex')
  ]
  return candidates.find(exists) ?? candidates[0]!
}

async function listEnabledPlugins(codexExecutable: string): Promise<EnabledPlugin[]> {
  if (isAbsolute(codexExecutable)) {
    try {
      await access(codexExecutable)
    } catch {
      fail(
        `Codex host CLI not found at ${codexExecutable}. Set CODEX_APP_PATH or pass --app-path for the desktop host under evaluation.`
      )
    }
  }
  // Listing unrelated remote marketplaces can stall the local runtime check.
  const { stdout } = await execFileAsync(
    codexExecutable,
    ['plugin', 'list', '--marketplace', tempadPluginName],
    {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024
    }
  )
  return parseEnabledPlugins(stdout)
}

function processEvidence(processes: RuntimeProcess[]): Array<{ pid: number; startedAt: string }> {
  return processes.map(({ pid, startedAtMs }) => ({
    pid,
    startedAt: new Date(startedAtMs).toISOString()
  }))
}

export async function runPreflight(
  args: AuthoringPreflightArguments
): Promise<AuthoringPreflightResult> {
  const runtime = await resolveRuntimeConfiguration(args.checkout)
  const codexExecutable = resolveCodexExecutable(args.appPath)
  const developmentBundlePath = join(
    args.checkout,
    'packages/extension/.output/chrome-mv3-dev/background.js'
  )
  const [
    cliStat,
    hubStat,
    hubBundle,
    processes,
    plugins,
    checkoutExtensionFingerprint,
    hubRuntimeIdentity,
    developmentBundleSource
  ] = await Promise.all([
    stat(runtime.paths.cli),
    stat(runtime.paths.hub),
    readFile(runtime.paths.hub),
    listRuntimeProcesses(),
    listEnabledPlugins(codexExecutable),
    resolveCheckoutExtensionFingerprint(args.checkout),
    readOptionalJson(runtime.hubRuntimeIdentityPath),
    readOptionalText(developmentBundlePath)
  ])
  const developmentBundleFingerprint = developmentBundleSource
    ? extractDevelopmentBundleFingerprint(developmentBundleSource)
    : null
  const runtimeProcesses = evaluateRuntimeProcesses(runtime.paths, processes)
  const hubBundleFingerprint = createHash('sha256').update(hubBundle).digest('hex')
  const pluginIdentity = evaluateTempadPluginIdentity(runtime.generatedVersion, plugins)
  const activeExtension = evaluateActiveExtensionRuntime(
    checkoutExtensionFingerprint,
    runtimeProcesses.hub,
    hubRuntimeIdentity,
    developmentBundleFingerprint
  )
  const issues = [...runtimeProcesses.issues, ...pluginIdentity.issues, ...activeExtension.issues]

  return {
    valid: issues.length === 0,
    checkedAt: new Date().toISOString(),
    checkout: args.checkout,
    runtime: {
      cli: {
        bundle: runtime.paths.cli,
        bundleModifiedAt: cliStat.mtime.toISOString(),
        processes: processEvidence(runtimeProcesses.cli)
      },
      hub: {
        bundle: runtime.paths.hub,
        bundleModifiedAt: hubStat.mtime.toISOString(),
        bundleFingerprint: hubBundleFingerprint,
        processFingerprint: activeExtension.hubRuntimeFingerprint,
        matchesBundle: activeExtension.hubRuntimeFingerprint
          ? activeExtension.hubRuntimeFingerprint === hubBundleFingerprint
          : null,
        processes: processEvidence(runtimeProcesses.hub)
      },
      extension: {
        checkoutFingerprint: checkoutExtensionFingerprint,
        identityFile: runtime.hubRuntimeIdentityPath,
        hubProcessId: activeExtension.hubProcessId,
        active: activeExtension.activeExtension
      }
    },
    plugin: {
      codexExecutable,
      generatedVersion: runtime.generatedVersion,
      installedVersion: pluginIdentity.installed?.version ?? null,
      installedPath: pluginIdentity.installed?.path ?? null
    },
    issues
  }
}

async function main(): Promise<void> {
  const args = parseArguments(process.argv.slice(2))
  if (!args) {
    console.log(usage())
    return
  }
  if (process.platform === 'win32') {
    fail('Authoring runtime process discovery is not implemented for Windows.')
  }
  const result = await runPreflight(args)
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  if (result.valid !== true) process.exitCode = 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
