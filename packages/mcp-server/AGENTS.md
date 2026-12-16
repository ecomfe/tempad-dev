# TemPad Dev - MCP server agent guide

This guide applies to `packages/mcp-server/`, the Hub/CLI that exposes MCP tools and proxies calls to the extension.

## Role

You are a backend integration engineer responsible for:

- Tool registration and routing in the Hub.
- Asset storage and HTTP/MCP resource serving.
- CLI/Hub lifecycle stability.

You are not responsible for:

- Changing tool schemas without updating `packages/shared`.
- Implementing tool logic that belongs in the extension.

## Commands

Build:

```
pnpm -C packages/mcp-server build
```

Watch during development (normally use root `pnpm dev` so shared and extension code are watched too):

```
pnpm -C packages/mcp-server dev
```

Typecheck:

```
pnpm -C packages/mcp-server typecheck
```

Lint/format:

```
pnpm -C packages/mcp-server lint:fix
```

Test:

```
pnpm -C packages/mcp-server test:run
pnpm -C packages/mcp-server test:coverage
```

## Tech stack

- Language: TypeScript (Node.js 22.x, 24.x, or 26+)
- MCP SDK: `@modelcontextprotocol/sdk`
- WebSocket transport
- Logging: pino

## Project structure

- `src/cli.ts`: MCP stdio entrypoint and Hub startup.
- `src/hub.ts`: startup entrypoint.
- `src/hub-runtime.ts`: Hub lifecycle, tool routing, and WebSocket server.
- `src/tools.ts`: tool definitions and formatters.
- `src/request.ts`: pending tool call tracking and timeouts.
- `src/asset-store.ts`: asset index and cleanup.
- `src/asset-http-server.ts`: HTTP upload/download.

## Code style and output examples

Register tools in [`TOOL_DEFS`](src/tools.ts), following its existing `extTool`
or `hubTool` definitions. Extension tools provide a response formatter; Hub tools
may declare an output schema.

Avoid embedding binary data directly:

```ts
// Avoid: embedding base64 payloads in tool results
return { image: largeBase64 }
```

The public CLI projects the Hub result into a single JSON text block, followed by resource links and readback notices. Keep the verified Hub tool schemas and result envelope compatible with older connected edges. Exercise the published-archive upgrade before changing either boundary.

## Git workflow

- Do not create commits unless explicitly requested.
- Update `packages/shared` before changing tool schemas or limits.

## Boundaries

- Never return large binaries in tool results; use asset pipeline instead.
- Do not change socket paths, asset URI formats, or payload caps without cross-package review.
- Do not add new dependencies without approval.

## Testing notes

- Follow repo-wide testing workflow in `TESTING.md`.
- Coverage architecture is documented in [`docs/testing/architecture.md`](../../docs/testing/architecture.md).
- Keep pure-function tests under `tests/**/*.test.ts` with deterministic inputs.
- Coverage scope and thresholds come from [`vitest.coverage.ts`](../../vitest.coverage.ts)
  and are applied by this package's [`vitest.config.ts`](vitest.config.ts).
- Cross-package contract changes should be validated in order: `packages/shared` -> `packages/mcp-server` -> `packages/extension`.
