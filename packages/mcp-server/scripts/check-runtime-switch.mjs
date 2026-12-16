import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { ResultSchema } from '@modelcontextprotocol/sdk/types.js'
import {
  TEMPAD_MCP_BRIDGE_SUBPROTOCOL,
  TEMPAD_MCP_BRIDGE_PROTOCOL_VERSION
} from '@tempad-dev/shared'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import console from 'node:console'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { connect, createServer } from 'node:net'
import { basename, dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, URL } from 'node:url'
import { promisify } from 'node:util'
import { build } from 'tsdown'
import { WebSocket } from 'ws'

import { runtimeEndpoint } from '../src/runtime-platform.ts'
import config from '../tsdown.prototype.config.ts'
import {
  FIXTURE_INITIALIZE_TIMEOUT_MS,
  RUNTIME_TEST_ENV,
  fixtureEnvironment,
  fixtureNodeArguments,
  fixtureProcesses,
  fixtureRoot,
  preserveFixtureEvidence
} from './runtime-test-platform.mjs'

if (process.env.TEMPAD_RUNTIME_EVIDENCE_DIR) await import('./runtime-startup-trace.mjs')

// Build fixtures from authored source and test-only manifest inputs. Never patch
// a generated runtime or use the user's release/checkout stores and services.
const packageRoot = fileURLToPath(new URL('..', import.meta.url))
const repo = join(packageRoot, '../..')
await mkdir(join(repo, '.dev'), { recursive: true })
const artifacts = await mkdtemp(join(repo, '.dev/runtime-switch-'))
await symlink(
  join(packageRoot, 'node_modules'),
  join(artifacts, 'node_modules'),
  process.platform === 'win32' ? 'junction' : 'dir'
)
const manifest = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'))
const origin = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const exec = promisify(execFile)
const results = []
const fetch = globalThis.fetch
let completed = false
async function artifact(version, incompatible = false) {
  const output = join(artifacts, version)
  await build({
    ...config,
    config: false,
    cwd: packageRoot,
    outDir: output,
    sourcemap: false,
    plugins: [
      ...config.plugins,
      {
        name: 'local-runtime-test-input',
        load(id) {
          if (resolve(id) === join(packageRoot, 'package.json'))
            return JSON.stringify({ ...manifest, version })
        },
        transform(code, id) {
          if (resolve(id) === join(packageRoot, 'src/runtime-prototype/edge.ts')) {
            const boundary = 'await edge.pause(extra.signal)'
            assert.ok(code.includes(boundary), 'fixture edge admission boundary changed')
            return code.replace(
              boundary,
              `const { writeFileSync } = await import('node:fs')
            const { join } = await import('node:path')
            const paused = edge.pause(extra.signal)
            writeFileSync(join(config.root, 'test-admission-paused-' + registration.sessionId), '')
            await paused`
            )
          }
          if (
            version === '0.11.1' &&
            resolve(id) === join(packageRoot, 'src/runtime-prototype/run.ts')
          ) {
            const boundary = "const { startHub } = await import('../hub-runtime')"
            assert.ok(code.includes(boundary), 'fixture Hub startup boundary changed')
            return code.replace(
              boundary,
              `
              if ((await import('node:fs')).existsSync(join(root, 'test-delay-hub')))
                await new Promise(resolve => setTimeout(resolve, 2000))
              ${boundary}`
            )
          }
          if (resolve(id) === join(packageRoot, 'src/runtime-prototype/supervisor.ts')) {
            const boundary = 'writeJournal(config.root, value)'
            assert.ok(code.includes(boundary), 'fixture handoff boundary changed')
            // Instrument the fixture source at the durable boundary. fs.watch
            // can coalesce phases or run after the next assertion; it cannot
            // establish where a crash actually occurred.
            code = code.replace(
              boundary,
              `${boundary}
    const faultPath = join(config.root, 'test-fault.json')
    if (existsSync(faultPath)) {
      const fault = JSON.parse(readFileSync(faultPath, 'utf8'))
      if (value.phase === fault.phase &&
          (value.phase !== 'committed' || value.active.version === fault.version)) {
        rmSync(faultPath)
        writeDurableJson(join(config.root, 'test-fault-observed.json'),
          { phase: value.phase, pid: process.pid })
        if (fault.action === 'crash') process.kill(process.pid, 'SIGKILL')
        else {
          const deadline = Date.now() + 5000
          while (!existsSync(join(config.root, 'test-fault-release'))) {
            if (Date.now() >= deadline) throw new Error('Fixture port barrier timed out')
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
          }
        }
      }
    }`
            )
            const activation = 'await activate(candidate.artifact, automatic)'
            assert.ok(code.includes(activation), 'fixture activation boundary changed')
            return code.replace(
              activation,
              `const holdPath = join(config.root, 'test-hold-before-drain')
    if (existsSync(holdPath)) {
      rmSync(holdPath)
      writeDurableJson(join(config.root, 'test-before-drain.json'), { prepared: true })
      const deadline = Date.now() + 30000
      while (!existsSync(join(config.root, 'test-release-drain'))) {
        if (Date.now() >= deadline) throw new Error('Fixture preparation barrier timed out')
        await pause(25)
      }
    }
    ${activation}`
            )
          }
          if (incompatible && resolve(id) === join(packageRoot, 'src/hub-runtime.ts'))
            return code.replace("title: 'TemPad Dev'", "title: 'Incompatible fixture'")
        }
      }
    ]
  })
  return join(output, 'runtime-prototype.mjs')
}
function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error.code === 'ESRCH') return false
    throw error
  }
}
async function until(check, label, timeout = 20000) {
  const deadline = performance.now() + timeout
  do {
    const value = await check()
    if (value) return value
    await delay(25)
  } while (performance.now() < deadline)
  throw new Error(`Timed out: ${label}`)
}
async function record(root, path) {
  try {
    return JSON.parse(await readFile(join(root, path), 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
}
async function rpc(root, method, params, path = 'supervisor.sock') {
  const socket = connect(runtimeEndpoint(dirname(join(root, path)), basename(path)))
  socket.setTimeout(5000, () => socket.destroy(new Error('Runtime test RPC timed out')))
  await once(socket, 'connect')
  const reply = new Promise((resolve, reject) => {
    let data = ''
    socket.once('error', reject)
    socket.once('close', () => reject(new Error('Runtime test RPC connection closed')))
    socket.on('data', (chunk) => {
      data += chunk
      if (data.includes('\n')) resolve(data.slice(0, data.indexOf('\n')))
    })
  })
  socket.write(
    JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }) + '\n'
  )
  try {
    const value = JSON.parse(await reply)
    if (value.error)
      throw Object.assign(new Error(value.error.message), {
        code: value.error.code,
        data: value.error.data
      })
    return value.result
  } finally {
    socket.destroy()
  }
}
async function applyHook(root, input) {
  return until(async () => {
    let result
    try {
      result = await rpc(root, 'tempad/client-hook', input, 'run/mcp.sock')
    } catch (error) {
      // Installed hooks retry the same invocation; a future clock is not admission.
      if (error.data?.code === 'MCP_HOOK_CLOCK_AHEAD') return false
      throw error
    }
    assert.equal(result.receipt?.invocationId, input.invocationId)
    return result.receipt.state === 'applied' && result
  }, 'durable hook application')
}
function ownedProcesses(root) {
  return fixtureProcesses(root, artifacts).map(({ pid }) => pid)
}
const session = {
  sessionId: 'session',
  fileKey: 'file',
  fileName: 'Switch fixture',
  pageId: '0:1',
  tabId: 1,
  documentId: 'document',
  busy: false
}
const structure = {
  roots: [{ id: '1:2', name: 'Fixture', type: 'FRAME', x: 0, y: 0, width: 100, height: 100 }]
}
const written = {
  rootNodeId: '1:2',
  nodeIdsByKey: { root: '1:2' },
  createdNodeIds: [],
  updatedNodeIds: ['1:2'],
  removedNodeIds: [],
  mutationCount: 1,
  verification: { status: 'passed', nodesChecked: 1, referencesChecked: 0, warnings: [] }
}
const call = (client, name, args = {}) =>
  client.callTool({ name, arguments: args }, undefined, { timeout: 30000 })

function assertToolError(result, message) {
  assert.equal(result.isError, true, JSON.stringify(result))
  assert.match(result.content[0].text, message)
}

async function scenario(a, b, mode, incompatible) {
  const root = await fixtureRoot('tp-sw-')
  const clients = []
  const edgePids = []
  const initializeMs = []
  const claudeStop = mode === 'claude-stop' || mode === 'claude-stop-rollback'
  const claudeSession = randomUUID()
  const claudeTurn = randomUUID()
  const claudeHook = (event, extra = {}) => ({
    version: 2,
    kind: 'claude',
    sessionId: claudeSession,
    turnId: claudeTurn,
    event,
    invocationId: randomUUID(),
    profile: { kind: 'release' },
    issuedAt: Date.now(),
    ...extra
  })
  let passed = false
  let extension, conflict
  let stderr = ''
  const command = (...args) =>
    exec(process.execPath, [a, '--root', root, ...args], {
      env: { ...process.env, ...RUNTIME_TEST_ENV },
      timeout: 390000,
      maxBuffer: 4 * 1024 * 1024
    })
  async function openClient(name) {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: fixtureNodeArguments([a, '--root', root]),
      stderr: 'pipe',
      env: {
        ...fixtureEnvironment(root),
        ...RUNTIME_TEST_ENV,
        TEMPAD_MCP_ALLOWED_EXTENSION_ORIGINS: origin,
        TEMPAD_MCP_AUTO_ACTIVATE_GRACE: '10'
      }
    })
    transport.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-20000)
    })
    const client = new Client({ name, version: '1' })
    clients.push(client)
    const started = performance.now()
    await client.connect(transport, { timeout: FIXTURE_INITIALIZE_TIMEOUT_MS })
    initializeMs.push(Math.round(performance.now() - started))
    assert.ok(transport.pid)
    edgePids.push(transport.pid)
    return client
  }
  try {
    for (let index = 0; index < 2; index++)
      await openClient(claudeStop && index === 0 ? 'claude-code' : 'switch-client')
    const initial = await record(root, 'supervisor.json')
    const endpoints = await record(root, 'endpoints.json')
    const catalog = await clients[0].listTools()
    let frames = [],
      calls = [],
      held,
      assetUrl,
      review
    async function attach() {
      frames = []
      let registered
      extension = new WebSocket(
        `ws://127.0.0.1:${endpoints.wsPort}`,
        [TEMPAD_MCP_BRIDGE_SUBPROTOCOL],
        { origin }
      )
      extension.on('message', (bytes) => {
        const message = JSON.parse(bytes)
        frames.push(message)
        if (message.type === 'designTaskState') review = message.task
        if (message.type === 'registered') {
          registered = message.id
          extension.send(
            JSON.stringify({
              type: 'runtimeHello',
              extensionVersion: '1.1.1',
              extensionRuntimeFingerprint: 'b'.repeat(64),
              protocolVersion: TEMPAD_MCP_BRIDGE_PROTOCOL_VERSION,
              terminalReceipts: true,
              durableTerminalReceipts: true
            })
          )
          extension.send(
            JSON.stringify({
              type: 'sessions',
              browserId: 'browser',
              activeSessionId: session.sessionId,
              sessions: [session],
              ...(review ? { reviews: [{ sessionId: session.sessionId, task: review }] } : {})
            })
          )
          extension.send(JSON.stringify({ type: 'activate' }))
        }
        if (message.type === 'state') assetUrl = message.assetServerUrl
        if (message.type !== 'toolCall') return
        calls.push(message)
        if (message.payload.name === 'apply_canvas') {
          held = message
          return
        }
        extension.send(
          JSON.stringify({
            type: 'toolResult',
            id: message.id,
            payload: message.payload.name === '__begin_design' ? message.payload.args : structure
          })
        )
      })
      await once(extension, 'open')
      await until(
        () =>
          assetUrl &&
          frames.some((frame) => frame.type === 'state' && frame.activeId === registered),
        'extension activation'
      )
    }
    await attach()
    if (claudeStop) {
      await assert.rejects(
        clients[0].request(
          { method: 'tempad/client-hook', params: claudeHook('UserPromptSubmit') },
          ResultSchema
        ),
        /runtime gateway/
      )
      await applyHook(root, claudeHook('UserPromptSubmit'))
    }
    const task = await call(clients[0], 'manage_design_task', {
      action: 'begin',
      title: mode,
      requestId: randomUUID(),
      sessionId: session.sessionId
    })
    assert.ok(!task.isError, JSON.stringify(task))
    const { taskId, epoch } = task.structuredContent
    if (claudeStop) {
      await applyHook(root, claudeHook('PostToolUse', { taskId }))
      const bound = (await record(root, 'state/design-tasks.json')).records.find(
        (value) => value.task.taskId === taskId
      )
      assert.equal(bound.task.client.kind, 'claude')
      assert.equal(bound.task.client.sessionId, claudeSession)
    }
    await call(clients[0], 'get_structure', { nodeId: '1:2', taskId, taskEpoch: epoch })
    const body = Buffer.from('persistent fixture asset')
    const hash = createHash('sha256').update(body).digest('hex')
    const url = `${assetUrl}/assets/${hash}.png`
    assert.equal(
      (await fetch(url, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body })).status,
      201
    )
    const beforeFile = await readFile(join(root, 'assets', `${hash}.png`))
    if (mode === 'normal') {
      await assert.rejects(command('--switch', a), /newer stable/)
      await assert.rejects(command('--switch', incompatible), /frozen MCP contract/)
    }
    // Both real cold probes finish before admitting the work held across drain.
    // Their startup/inspection/catalog/shutdown budgets must not consume that work's deadline.
    await writeFile(join(root, 'test-hold-before-drain'), '')
    const update = command('--switch', b).then(
      (value) => JSON.parse(value.stdout),
      (error) => ({ interrupted: error.message })
    )
    const updateBoundary = (check, label, timeout) =>
      Promise.race([
        until(check, label, timeout),
        update.then((outcome) => {
          throw new Error(`Switch ended before ${label}: ${JSON.stringify(outcome)}`)
        })
      ])
    await updateBoundary(
      () => record(root, 'test-before-drain.json'),
      'candidate and active verification',
      10_000 + 2 * (15_000 + 5000 + 10_000 + 6000)
    )
    const write = call(clients[0], 'apply_canvas', {
      mode: 'update',
      targetNodeId: '1:2',
      markup: '<frame key="root" />',
      taskId,
      taskEpoch: epoch
    })
    const lost = write.catch((error) => ({ transportError: error.message }))
    await until(() => held, 'one admitted write')
    assert.ok(held.terminalReceipt)
    let upload, uploaded
    if (mode === 'normal') {
      const content = Buffer.from('upload spanning drain')
      const digest = createHash('sha256').update(content).digest('hex')
      upload = request(`${assetUrl}/assets/${digest}.png`, {
        method: 'POST',
        headers: { 'Content-Type': 'image/png', 'Content-Length': content.length }
      })
      uploaded = new Promise((resolve, reject) => {
        upload.once('error', reject)
        upload.once('response', (response) => {
          response.resume()
          resolve(response.statusCode)
        })
      })
      void uploaded.catch(() => {})
      upload.write(content.subarray(0, 1))
      await until(
        async () => (await rpc(root, 'tempad/runtime-status')).blockers.includes('asset transfers'),
        'upload admitted'
      )
    }
    if (mode === 'orphan') {
      extension.terminate()
      await lost
    }
    const hooks = []
    const stopDuringPause = mode !== 'normal' && mode !== 'orphan'
    let portBarrier
    let newEdge
    if (mode === 'initial-attach') {
      await writeFile(join(root, 'test-delay-hub'), '')
      newEdge = (async () => {
        await until(
          async () => (await record(root, 'switch.json'))?.phase === 'old-stopped',
          'delayed replacement startup'
        )
        const client = await openClient('during-handoff')
        assert.deepEqual(await client.listTools(), catalog)
      })()
      void newEdge.catch(() => {})
    }
    if (
      ['preparing', 'old-stopped', 'candidate-ready', 'committed', 'port-conflict'].includes(mode)
    ) {
      await writeFile(
        join(root, 'test-fault.json'),
        JSON.stringify({
          phase: mode === 'port-conflict' ? 'old-stopped' : mode,
          action: mode === 'port-conflict' ? 'hold' : 'crash',
          version: '0.11.1'
        })
      )
      if (mode === 'port-conflict') {
        portBarrier = (async () => {
          await until(
            () => record(root, 'test-fault-observed.json'),
            'port conflict boundary',
            90_000
          )
          conflict = createServer()
          conflict.listen(endpoints.wsPort, '127.0.0.1')
          await once(conflict, 'listening')
          await writeFile(join(root, 'test-fault-release'), '')
          // Windows ACL checks can outlast a fixed hold. Keep the port until the
          // supervisor durably rejects this candidate, then let the old Hub bind.
          await until(
            async () => {
              const journal = await record(root, 'switch.json')
              return journal?.phase === 'old-stopped' && !journal.candidate && journal.failure
            },
            'port conflict rollback',
            90_000
          )
          conflict.close()
        })()
        void portBarrier.catch(() => {})
      }
    }
    await writeFile(join(root, 'test-release-drain'), '')
    if (mode !== 'orphan') {
      await updateBoundary(
        async () =>
          (await readdir(root)).filter((name) => name.startsWith('test-admission-paused-'))
            .length === 2,
        'edge admission pause'
      )
      const count = calls.length
      await assert.rejects(
        call(clients[1], 'get_structure', { nodeId: '1:2' }),
        (error) => error.data?.dispatched === false
      )
      assert.equal(calls.length, count)
      const hook = {
        version: 1,
        kind: 'claude',
        sessionId: 'no-bound-task',
        event: 'Interrupt',
        invocationId: randomUUID()
      }
      hooks.push(hook)
      await rpc(root, 'tempad/client-hook', hook, 'run/mcp.sock')
      if (stopDuringPause) {
        const requestId = randomUUID()
        extension.send(
          JSON.stringify({
            type: 'designAction',
            sessionId: session.sessionId,
            action: { requestId, taskId, epoch, action: 'stop' }
          })
        )
        await until(
          () =>
            frames.some(
              (frame) =>
                frame.type === 'designActionResult' &&
                frame.result.requestId === requestId &&
                frame.result.status === 'delivered'
            ),
          'Stop during admission pause'
        )
      }
      extension.send(JSON.stringify({ type: 'toolResult', id: held.id, payload: written }))
      assert.ok(!(await lost).isError)
      if (upload) {
        const pending = await updateBoundary(async () => {
          const state = await rpc(root, 'tempad/runtime-status')
          return state.gated && state
        }, 'Hub drain after edge admission')
        assert.ok(pending.gated && pending.blockers.includes('asset transfers'))
        assert.equal(pending.hubPid, initial.hubPid)
        upload.end(Buffer.from('upload spanning drain').subarray(1))
        assert.equal(await uploaded, 201)
      }
    }
    const outcome = await update
    await writeFile(join(root, 'test-switch-outcome.json'), JSON.stringify(outcome), {
      mode: 0o600
    })
    await portBarrier
    await newEdge
    const settled = await until(
      async () => {
        try {
          const status = await rpc(root, 'tempad/runtime-status')
          return status.phase === 'committed' && !status.gated && status
        } catch {
          return false
        }
      },
      'committed runtime and attached edges',
      90000
    )
    if (mode === 'normal' || mode === 'orphan' || mode === 'initial-attach' || claudeStop)
      assert.equal(outcome.status, 'activated', JSON.stringify(outcome))
    if (mode === 'port-conflict')
      assert.equal(outcome.status, 'rolled-back', JSON.stringify(outcome))
    if (
      ['preparing', 'old-stopped', 'candidate-ready', 'committed', 'port-conflict'].includes(mode)
    )
      assert.deepEqual(await record(root, 'test-fault-observed.json'), {
        phase: mode === 'port-conflict' ? 'old-stopped' : mode,
        pid: initial.pid
      })
    assert.deepEqual(await record(root, 'endpoints.json'), endpoints)
    assert.deepEqual(await clients[0].listTools(), catalog)
    assert.deepEqual(await clients[1].listTools(), catalog)
    for (const client of clients)
      await until(async () => {
        try {
          return !(await call(client, 'list_design_sessions')).isError
        } catch {
          return false
        }
      }, 'initialized edge data connection')
    await clients[0].ping()
    assert.equal(await (await fetch(url)).text(), body.toString())
    assert.deepEqual(await readFile(join(root, 'assets', `${hash}.png`)), beforeFile)
    assert.equal(
      (await fetch(url, { headers: { Origin: 'https://attacker.invalid' } })).status,
      403
    )
    extension?.terminate()
    await attach()
    if (mode === 'orphan') {
      const blocked = JSON.parse((await command('--runtime-status')).stdout)
      assert.ok(JSON.stringify(blocked).includes(held.id))
      const snapshot = await record(root, 'state/design-tasks.json')
      assert.ok(snapshot.records.some((value) => value.execution?.id === held.id))
      extension.send(
        JSON.stringify({ type: 'toolCompletion', id: held.id, ...held.terminalReceipt })
      )
      await until(
        () => frames.some((frame) => frame.type === 'toolCompletionAck' && frame.id === held.id),
        'old-generation receipt accepted'
      )
      assert.ok(
        !(await record(root, 'state/design-tasks.json')).records.some(
          (value) => value.execution?.id === held.id
        )
      )
    }
    for (const input of hooks)
      assert.deepEqual(await rpc(root, 'tempad/client-hook', input, 'run/mcp.sock'), {})
    const saved = (await record(root, 'state/design-tasks.json')).records.find(
      (value) => value.task.taskId === taskId
    )
    assert.equal(saved.task.status, mode === 'orphan' || stopDuringPause ? 'cancelled' : 'paused')
    if (mode === 'preparing') {
      // The crash precedes shutdown admission. The successor retains the live
      // A Hub and stages B, so the task lease must not change.
      assert.equal(settled.hubId, initial.hubId)
      assert.equal(settled.active.version, '0.11.0')
      assert.equal(settled.candidate.version, '0.11.1')
      assert.equal(saved.task.epoch, epoch)
    } else assert.ok(saved.task.epoch > epoch)
    if (mode === 'normal') {
      const [owner, other] = clients
      assertToolError(
        await call(other, 'get_design_task', { taskId }),
        /DESIGN_TASK_OWNER_MISMATCH/
      )
      const restored = (await call(owner, 'get_design_task', { taskId })).structuredContent
      assert.equal(restored.taskId, taskId)
      assert.equal(restored.status, 'paused')
      assert.equal(restored.needsRead, true)
      assertToolError(
        await call(owner, 'manage_design_task', { action: 'resume', taskId, epoch }),
        /Stale task lease/
      )
      const resume = { action: 'resume', taskId, epoch: restored.epoch }
      assertToolError(await call(other, 'manage_design_task', resume), /DESIGN_TASK_OWNER_MISMATCH/)
      const resumed = (await call(owner, 'manage_design_task', resume)).structuredContent
      assert.equal(resumed.status, 'active')
      assert.ok(resumed.epoch > restored.epoch)
      const target = { taskId, taskEpoch: resumed.epoch }
      const edit = {
        mode: 'update',
        targetNodeId: '1:2',
        markup: '<frame key="after" />',
        ...target
      }
      assertToolError(await call(owner, 'apply_canvas', edit), /require readback/)
      assert.ok(!(await call(owner, 'get_structure', { nodeId: '1:2', ...target })).isError)
      const freshWrite = call(owner, 'apply_canvas', edit)
      await until(() => held?.payload.args.markup === edit.markup, 'explicit post-read write')
      extension.send(JSON.stringify({ type: 'toolResult', id: held.id, payload: written }))
      assert.ok(!(await freshWrite).isError)
    }
    if (mode === 'normal' || mode === 'claude-stop-rollback') {
      assert.deepEqual(JSON.parse((await command('--recover-runtime')).stdout), {
        status: 'recovered',
        version: '0.11.1'
      })
      assert.equal((await rpc(root, 'tempad/runtime-status')).hubId, settled.hubId)
      // Both cancellation and a yet-undelivered Claude notice must survive rollback.
      if (!claudeStop)
        extension.send(
          JSON.stringify({
            type: 'designAction',
            sessionId: session.sessionId,
            action: { requestId: randomUUID(), taskId, epoch: review.epoch, action: 'stop' }
          })
        )
      await until(
        async () =>
          (await record(root, 'state/design-tasks.json')).records.find(
            (value) => value.task.taskId === taskId
          )?.task.status === 'cancelled',
        'post-activation Stop'
      )
      assert.ok(ownedProcesses(root).includes(settled.hubPid))
      process.kill(settled.hubPid, 'SIGKILL')
      const rollback = await until(
        async () => {
          try {
            const status = await rpc(root, 'tempad/runtime-status')
            return !status.gated && status.active.version === '0.11.0' && status
          } catch {
            return false
          }
        },
        'rollback after active Hub failure',
        90000
      )
      assert.ok(rollback.failure)
      for (const client of clients)
        await until(async () => {
          try {
            return !(await call(client, 'list_design_sessions')).isError
          } catch {
            return false
          }
        }, 'edge data connection after rollback')
      assert.equal(
        (await record(root, 'state/design-tasks.json')).records.find(
          (value) => value.task.taskId === taskId
        ).task.status,
        'cancelled'
      )
      assert.deepEqual(await clients[0].listTools(), catalog)
      if (mode === 'normal') {
        extension?.terminate()
        await attach()
        const cancelled = (await call(clients[0], 'get_design_task', { taskId })).structuredContent
        assert.equal(cancelled.status, 'cancelled')
        assertToolError(
          await call(clients[0], 'manage_design_task', {
            action: 'resume',
            taskId,
            epoch: cancelled.epoch
          }),
          /cannot resume/
        )
        assertToolError(
          await call(clients[1], 'get_design_task', { taskId }),
          /DESIGN_TASK_OWNER_MISMATCH/
        )
      }
      assert.equal(await (await fetch(url)).text(), body.toString())
      await assert.rejects(command('--switch', b), /quarantined/)
    }
    if (claudeStop) {
      const input = claudeHook('PreToolUse')
      const result = await applyHook(root, input)
      assert.equal(result.output?.hookSpecificOutput?.hookEventName, 'PreToolUse')
      assert.ok(
        result.output.hookSpecificOutput.additionalContext.includes(
          `The user stopped Figma design task ${taskId}.`
        )
      )
      assert.deepEqual(await applyHook(root, input), result)
      assert.equal((await applyHook(root, claudeHook('PostToolUse'))).output, undefined)
      assert.equal(
        (await record(root, 'state/design-tasks.json')).records.find(
          (value) => value.task.taskId === taskId
        ).task.status,
        'cancelled'
      )
    }
    assert.ok(edgePids.every(alive), 'The original initialized edges must survive handoff.')
    const writes = calls
      .filter((value) => value.payload.name === 'apply_canvas')
      .map((value) => value.payload.args.markup)
    assert.deepEqual(
      writes,
      mode === 'normal'
        ? ['<frame key="root" />', '<frame key="after" />']
        : ['<frame key="root" />']
    )
    results.push({
      mode,
      outcome,
      active: settled.active.version,
      initializedClients: clients.length,
      initializeMs,
      writes: writes.length
    })
    passed = true
  } catch (error) {
    await preserveFixtureEvidence(root, `${mode}: ${error.stack}\n${stderr}`)
    throw new Error(`${mode}: ${error.message}\n${stderr}\nRoot: ${root}`, { cause: error })
  } finally {
    conflict?.close()
    extension?.terminate()
    await Promise.allSettled(clients.map((client) => client.close()))
    for (const signal of ['SIGTERM', 'SIGKILL']) {
      for (const pid of ownedProcesses(root)) {
        try {
          process.kill(pid, signal)
        } catch (error) {
          if (error.code !== 'ESRCH') console.error(`Fixture cleanup failed: ${error.message}`)
        }
      }
      await until(() => !ownedProcesses(root).some(alive), 'fixture cleanup', 5000).catch(() => {})
    }
    assert.equal(ownedProcesses(root).length, 0)
    if (passed && !process.env.TEMPAD_KEEP_PROTOTYPE)
      await rm(root, { recursive: true, force: true })
  }
}

async function coldAttachment(entry) {
  const root = await fixtureRoot('tp-sw-cold-')
  const clients = []
  let passed = false
  let stderr = ''
  async function openClient() {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: fixtureNodeArguments([entry, '--root', root]),
      stderr: 'pipe',
      env: { ...fixtureEnvironment(root), ...RUNTIME_TEST_ENV }
    })
    transport.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-20000)
    })
    const client = new Client({ name: 'cold-start', version: '1' })
    clients.push(client)
    await client.connect(transport, { timeout: FIXTURE_INITIALIZE_TIMEOUT_MS })
    return { client, pid: transport.pid }
  }
  try {
    const first = await openClient()
    const catalog = await first.client.listTools()
    const initial = await record(root, 'supervisor.json')
    // Kill the edge first so its established recovery cannot publish an endpoint.
    // Leave real writer leases intact; a fresh edge must wait for cold recovery.
    process.kill(first.pid, 'SIGKILL')
    process.kill(initial.pid, 'SIGKILL')
    process.kill(initial.hubPid, 'SIGKILL')
    // Awaiting the SDK close before killing the owners lets last-client shutdown
    // release the leases, turning this crash fixture into a graceful shutdown.
    await first.client.close()
    await until(() => !alive(initial.pid) && !alive(initial.hubPid), 'cold process exit')
    const locks = await Promise.all(
      ['run/hub.lock.lock', 'state/.tempad-hub-writer.lock', 'assets/.tempad-hub-writer.lock'].map(
        async (path) => ({ path: join(root, path), mtime: (await stat(join(root, path))).mtimeMs })
      )
    )
    const staleMs = Number(RUNTIME_TEST_ENV.TEMPAD_MCP_HUB_LOCK_STALE_MS)
    const expiresAt = Math.max(...locks.map(({ mtime }) => mtime)) + staleMs
    assert.ok(Date.now() < expiresAt, 'cold recovery must start with an unexpired writer lease')
    const started = performance.now()
    const connecting = openClient().then((second) => {
      assert.ok(Date.now() >= expiresAt, 'cold recovery must respect writer expiry')
      return second
    })
    void connecting.catch(() => {})
    // A replacement must not overwrite any still-owned writer lock. Measure
    // the real heartbeat, including the filesystem's timestamp precision.
    while (Date.now() < expiresAt) {
      for (const { path, mtime } of locks) {
        const observed = await stat(path).catch((error) => {
          if (error.code !== 'ENOENT') throw error
        })
        if (Date.now() < mtime + staleMs) assert.equal(observed?.mtimeMs, mtime)
      }
      await delay(25)
    }
    const second = await connecting
    const elapsed = performance.now() - started
    assert.deepEqual(await second.client.listTools(), catalog)
    await second.client.ping()
    results.push({
      mode: 'cold-attach',
      elapsedMs: Math.round(elapsed),
      initializedClients: 1,
      writes: 0
    })
    passed = true
  } catch (error) {
    await preserveFixtureEvidence(root, `cold-attach: ${error.stack}\n${stderr}`)
    throw new Error(`cold-attach: ${error.message}\n${stderr}\nRoot: ${root}`, { cause: error })
  } finally {
    await Promise.allSettled(clients.map((client) => client.close()))
    for (const pid of ownedProcesses(root)) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch (error) {
        if (error.code !== 'ESRCH') console.error(`Fixture cleanup failed: ${error.message}`)
      }
    }
    await until(() => !ownedProcesses(root).some(alive), 'cold fixture cleanup', 5000)
    if (passed && !process.env.TEMPAD_KEEP_PROTOTYPE)
      await rm(root, { recursive: true, force: true })
  }
}
try {
  const a = await artifact('0.11.0')
  const b = await artifact('0.11.1')
  const incompatible = await artifact('0.11.2', true)
  const cases = (
    process.env.TEMPAD_SWITCH_CASES ??
    'normal,orphan,preparing,old-stopped,candidate-ready,committed,port-conflict,claude-stop,claude-stop-rollback,initial-attach,cold-attach'
  ).split(',')
  const shard = process.env.TEMPAD_SWITCH_SHARD
  assert.ok(!shard || shard === '1' || shard === '2', 'TEMPAD_SWITCH_SHARD must be 1 or 2')
  // Balance lifecycle checks against crash recovery and cold attachment. New
  // cases join the recovery shard automatically instead of disappearing from CI.
  const lifecycle = new Set(['normal', 'orphan', 'claude-stop', 'claude-stop-rollback'])
  const selected = shard ? cases.filter((mode) => lifecycle.has(mode) === (shard === '1')) : cases
  for (const mode of selected) {
    if (mode === 'cold-attach') await coldAttachment(a)
    else await scenario(a, b, mode, incompatible)
    console.log(`Runtime switch case passed: ${mode}`)
  }
  console.log(JSON.stringify({ valid: true, cases: results }, null, 2))
  completed = true
} finally {
  // Failed probes retain their own root and executable evidence for diagnosis.
  if (!process.env.TEMPAD_KEEP_PROTOTYPE && completed)
    await rm(artifacts, { recursive: true, force: true })
}
