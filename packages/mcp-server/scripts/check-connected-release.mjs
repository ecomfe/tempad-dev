import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import assert from 'node:assert/strict'
import console from 'node:console'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import WebSocket from 'ws'

import { fixtureEnvironment, fixtureRoot, RUNTIME_TEST_ENV } from './runtime-test-platform.mjs'

// The private registry fixture serves exact archives to unmodified release processes.
const [priorPath, candidatePath] = process.argv.slice(2)
if (!priorPath || !candidatePath || process.platform === 'win32')
  throw new Error('On Unix, pass the reviewed 2.x baseline and the verified candidate archive.')
const root = await fixtureRoot('tp-live-')
const run = join(root, 'run')
const state = join(root, 'state')
const origin = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const env = {
  ...fixtureEnvironment(join(root, 'home'), root),
  ...RUNTIME_TEST_ENV,
  TEMPAD_MCP_RUNTIME_DIR: run,
  TEMPAD_MCP_STATE_DIR: state,
  TEMPAD_MCP_ASSET_DIR: join(root, 'assets'),
  TEMPAD_MCP_LOG_DIR: join(root, 'logs'),
  TEMPAD_MCP_ALLOWED_EXTENSION_ORIGINS: origin
}
Object.assign(process.env, env)
const { verifyArchive, endLogging } = await import('../dist/runtime-verification.mjs')
const json = async (path) => JSON.parse(await readFile(path, 'utf8'))
const receipt = await json(candidatePath + '.json')
const bytes = await readFile(candidatePath)
const version = receipt.version
assert.match(version, /^2\./)
async function unpack(data, version, integrity) {
  const dir = join(root, version)
  const { files, manifest } = verifyArchive(data, version, integrity)
  for (const [name, value] of files) {
    const path = join(dir, name)
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    await writeFile(path, value, { mode: 0o600, flag: 'wx' })
  }
  return { cli: join(dir, 'dist/cli.mjs'), manifest }
}
const candidate = await unpack(bytes, version, receipt.integrity)
const { baseline, decision } = candidate.manifest.guidanceReview
const priorVersion = baseline.version
assert.match(priorVersion, /^2\./)
const prior = await unpack(await readFile(priorPath), priorVersion, baseline.integrity)
const priorStructured = priorVersion.startsWith('2.0.')
const restart = decision === 'new-epoch'
assert.equal(candidate.manifest.wireHash, prior.manifest.wireHash)
if (restart) assert.ok(candidate.manifest.guidanceEpoch > prior.manifest.guidanceEpoch)
else assert.equal(candidate.manifest.guidanceEpoch, prior.manifest.guidanceEpoch)
const tarball = '/@tempad-dev/mcp/-/mcp-' + version + '.tgz'
const metadata = {
  name: '@tempad-dev/mcp',
  version,
  dist: { integrity: receipt.integrity, tarball: 'https://registry.npmjs.org' + tarball }
}
const publish = Promise.withResolvers()
let downloads = 0
const registry = createServer(async (req, res) => {
  await publish.promise
  if (req.url === tarball) {
    downloads++
    res.end(bytes)
    return
  }
  if (req.url === '/@tempad-dev%2fmcp') {
    res.end(
      JSON.stringify({
        name: metadata.name,
        'dist-tags': { latest: version },
        versions: { [version]: metadata }
      })
    )
    return
  }
  res.writeHead(404).end()
})
await once(registry.listen(0, '127.0.0.1'), 'listening')
const registryUrl = 'http://127.0.0.1:' + registry.address().port
const wrapper = join(root, 'node')
const preload = join(root, 'registry.mjs')
// Descendants intentionally drop NODE_OPTIONS. The private launcher preserves
// their normal arguments and the real archives, including the old verifier.
const quote = (value) => "'" + value.replaceAll("'", "'\"'\"'") + "'"
await writeFile(
  wrapper,
  '#!/bin/sh\nexec ' + quote(process.execPath) + ' --import ' + quote(preload) + ' "$@"\n',
  { mode: 0o700 }
)
await writeFile(
  preload,
  `process.execPath = ${JSON.stringify(wrapper)}
const original = globalThis.fetch
globalThis.fetch = (input, init) => {
  const url = new URL(input)
  if (url.origin === 'https://registry.npmjs.org')
    return original(${JSON.stringify(registryUrl)} + url.pathname, init)
  if (url.hostname === '127.0.0.1') return original(input,init)
  throw new Error('Unexpected fixture network request: '+url.origin)
}`
)
const clients = []
async function connect(release, name) {
  const transport = new StdioClientTransport({
    command: wrapper,
    args: [release.cli, '--runtime-updates=stable'],
    env,
    stderr: 'pipe'
  })
  const client = new Client({ name, version: '1' })
  clients.push(client)
  transport.stderr.on('data', (chunk) => process.stderr.write(chunk))
  await client.connect(transport, { timeout: 95000 })
  return client
}
async function check(client, structured = false) {
  const catalog = await client.listTools()
  assert.equal(
    'outputSchema' in catalog.tools.find((t) => t.name === 'list_design_sessions'),
    structured
  )
  const result = await client.callTool({ name: 'list_design_sessions', arguments: {} })
  assert.notEqual(result.isError, true)
  assert.equal('structuredContent' in result, structured)
  assert.equal(result.content.length, 1)
  assert.ok(Array.isArray(JSON.parse(result.content[0].text).sessions))
}
function priorPayload(result) {
  assert.notEqual(result.isError, true)
  return priorStructured ? result.structuredContent : JSON.parse(result.content[0].text)
}
async function until(check, label, ms = 90000) {
  const start = Date.now()
  do {
    if (await check()) return
    await delay(100)
  } while (Date.now() - start < ms)
  throw new Error('Timeout: ' + label)
}
const identity = () => json(join(run, 'hub-runtime.json'))
const supervisor = () => json(join(state, 'runtime', 'supervisor.json'))
const idle = () =>
  delay(
    Number(RUNTIME_TEST_ENV.TEMPAD_MCP_RUNTIME_AUTO_IDLE_MS) +
      2 * Number(RUNTIME_TEST_ENV.TEMPAD_MCP_CONTROL_RENEW_MS)
  )
const stopped = () =>
  until(
    () =>
      !existsSync(join(run, 'hub-runtime.json')) &&
      !existsSync(join(state, 'runtime', 'supervisor.json')),
    'fixture shutdown'
  )
let socket
async function disconnect() {
  socket?.terminate()
  await Promise.allSettled(clients.splice(0).map((c) => c.close()))
}
let success = false
try {
  const first = await connect(prior, 'connected-release-one')
  const second = await connect(prior, 'connected-release-two')
  const checkExisting = async () => {
    await check(first, priorStructured)
    await check(second, priorStructured)
  }
  await checkExisting()
  const before = await identity()
  const control = await supervisor()
  assert.equal(before.packageVersion, priorVersion)
  const early = await connect(candidate, 'new-cli-before-handoff')
  await check(early)
  await early.close()
  assert.equal((await identity()).processId, before.processId)
  const page = {
    sessionId: 'page',
    fileKey: 'fixture',
    fileName: 'Fixture',
    pageId: '0:1',
    tabId: 1,
    documentId: 'd',
    busy: false
  }
  socket = new WebSocket('ws://127.0.0.1:' + before.wsPort, ['tempad-mcp'], { origin })
  const send = (message) => socket.send(JSON.stringify(message))
  let id, active, writeFrame, acked
  let dispatched = 0
  socket.on('message', (data) => {
    const m = JSON.parse(data)
    if (m.type === 'registered') {
      id = m.id
      send({
        type: 'runtimeHello',
        protocolVersion: 15,
        extensionVersion: '1.1.2',
        extensionRuntimeFingerprint: 'b'.repeat(64),
        terminalReceipts: true,
        durableTerminalReceipts: true
      })
      send({
        type: 'sessions',
        browserId: 'browser',
        activeSessionId: page.sessionId,
        sessions: [page]
      })
      send({ type: 'activate' })
    } else if (m.type === 'state') active = id && m.activeId === id
    else if (m.type === 'toolCall' && m.payload.name === 'apply_canvas') {
      dispatched++
      writeFrame = m
    } else if (m.type === 'toolCall')
      send({ type: 'toolResult', id: m.id, payload: m.payload.args })
    else if (m.type === 'toolCompletionAck') acked = m.accepted
  })
  await until(() => active, 'active extension')
  const task = priorPayload(
    await first.callTool({
      name: 'manage_design_task',
      arguments: {
        action: 'begin',
        requestId: randomUUID(),
        title: 'Held write',
        sessionId: page.sessionId
      }
    })
  )
  assert.ok(task?.taskId)
  const writing = first.callTool(
    {
      name: 'apply_canvas',
      arguments: {
        taskId: task.taskId,
        taskEpoch: task.epoch,
        mode: 'update',
        targetNodeId: '1:2',
        markup: '<frame key="root" />'
      }
    },
    undefined,
    { timeout: 120000 }
  )
  writing.catch(() => {})
  await until(() => writeFrame, 'dispatch')
  publish.resolve()
  await until(async () => {
    const { selection, candidate } = await json(join(state, 'runtime', 'updates.json'))
    if (!restart) return candidate?.version === version
    if (selection?.latest !== version) return false
    assert.deepEqual(selection.latestReasons, ['Guidance epoch changed; restart MCP'])
    assert.equal(candidate, undefined)
    return true
  }, 'background compatibility check')
  await idle()
  assert.equal((await identity()).processId, before.processId)
  send({
    type: 'toolResult',
    id: writeFrame.id,
    payload: {
      rootNodeId: '1:2',
      nodeIdsByKey: { root: '1:2' },
      createdNodeIds: [],
      updatedNodeIds: ['1:2'],
      removedNodeIds: [],
      mutationCount: 1,
      verification: { status: 'passed', nodesChecked: 1, referencesChecked: 0, warnings: [] }
    }
  })
  assert.equal(priorPayload(await writing).mutationCount, 1)
  send({ type: 'toolCompletion', id: writeFrame.id, ...writeFrame.terminalReceipt })
  await until(() => acked, 'durable write receipt')
  if (restart) {
    await idle()
    assert.equal((await identity()).processId, before.processId)
  } else {
    await until(async () => {
      try {
        return (await identity()).packageVersion === version
      } catch (e) {
        if (e.code === 'ENOENT') return false
        throw e
      }
    }, 'idle Hub switch')
  }
  await checkExisting()
  const recovered = await first.callTool({
    name: 'get_design_task',
    arguments: { taskId: task.taskId }
  })
  assert.equal(priorPayload(recovered).taskId, task.taskId)
  if (restart) {
    await disconnect()
    await stopped()
  }
  const modern = await connect(candidate, 'connected-release-new')
  await check(modern)
  if (restart) {
    const { records } = await json(join(state, 'design-tasks.json'))
    assert.ok(records.some((record) => record.task?.taskId === task.taskId))
    assert.notEqual((await supervisor()).pid, control.pid)
  } else {
    await checkExisting()
    assert.equal((await supervisor()).pid, control.pid)
  }
  assert.equal((await identity()).packageVersion, version)
  assert.notEqual((await identity()).processId, before.processId)
  assert.equal(dispatched, 1)
  assert.equal(downloads, 1)
  success = true
  console.log(
    JSON.stringify({
      from: priorVersion,
      to: version,
      oldConnections: 2,
      newConnectionsAfterSwitch: 1,
      newCliOnOldHub: true,
      downloads,
      dispatchedWrites: dispatched,
      supervisorPreserved: !restart,
      hubReplaced: true
    })
  )
} finally {
  publish.resolve()
  await disconnect()
  registry.closeAllConnections()
  await new Promise((resolve) => registry.close(resolve))
  endLogging()
  if (success) {
    await stopped()
    await rm(root, { recursive: true, force: true })
  } else console.error('Fixture evidence: ' + root)
}
