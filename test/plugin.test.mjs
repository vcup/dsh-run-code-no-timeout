import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import * as plugin from '../index.js'

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))
const PACKAGE_DIR = dirname(PLUGIN_DIR)
const CORDIS_ORIGINAL = Symbol.for('cordis.original')
const OFFERS_BINDING = Object.getOwnPropertySymbols
const DSH_PACKAGES = process.env.DSH_NODE_MODULES
  ?? '/home/vcup/.local/share/fnm/node-versions/v26.15.0/installation/lib/node_modules/@deepseek-ai/dsh/node_modules'

async function dshModule(name) {
  return import(pathToFileURL(join(DSH_PACKAGES, '@deepseek-ai', name, 'lib', 'index.js')).href)
}

const { Context } = await dshModule('cordis')
const SessionData = (await dshModule('dsh-session-data-persisted')).default
const SessionProjections = (await dshModule('dsh-session-projection')).default
const SystemPrompt = (await dshModule('dsh-system-prompt')).default
const ToolRuntime = (await dshModule('dsh-tools')).default
const PtcRuntime = (await dshModule('dsh-ptc-runtime')).default
const PtcPlugin = await dshModule('dsh-tool-registry-ptc')

class FakeRuntime extends PtcRuntime {
  language = 'typescript'
  isolation = 'fake'
  requests = []
  specs = []

  get timeout() {
    return { defaultMs: 120000, maxMs: 600000 }
  }

  get sandboxMode() {
    return undefined
  }

  resolve(request) {
    this.requests.push(request)
    return {
      ...request,
      cwd: process.cwd(),
      timeoutMs: request.timeoutMs === null || request.timeoutMs === undefined ? 120000 : request.timeoutMs,
    }
  }

  async run(spec) {
    this.specs.push(spec)
    return { output: [{ type: 'text', text: 'ok' }] }
  }
}

async function makeContext(Runtime = FakeRuntime) {
  const ctx = new Context()
  await ctx.plugin(SessionData)
  await ctx.plugin(SessionProjections)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(Runtime)
  await ctx.plugin(PtcPlugin)
  return ctx
}

async function applyPlugin(ctx) {
  const fiber = ctx.plugin(plugin)
  await fiber
  return fiber
}

function rawRuntime(ctx) {
  const runtime = ctx.get('ptcRuntime')
  return runtime[CORDIS_ORIGINAL] ?? runtime
}

function schemaKeys(definition) {
  return Object.keys(definition.parameters.properties)
}

async function executeRunCode(ctx, args, signal = new AbortController().signal) {
  return ctx.tools.execute({
    signal,
    calls: [{ type: 'tool-call', id: 'call-1', name: 'run_code', arguments: JSON.stringify(args) }],
  })
}

describe('run_code schema and runtime surface', () => {
  let ctx
  let fiber

  before(async () => {
    ctx = await makeContext()
    fiber = await applyPlugin(ctx)
  })

  after(async () => {
    await fiber.dispose()
  })

  it('removes only the timeout control from run_code parameters', () => {
    const definition = ctx.tools.get('run_code')
    const keys = schemaKeys(definition)
    assert.deepEqual(keys, ['code', 'description'])
    assert.equal(definition.parameters.required.includes('code'), true)
    assert.equal(definition.parameters.required.includes('description'), true)
  })

  it('offers one stable copy that keeps its origin and description', () => {
    const definition = ctx.tools.get('run_code')
    assert.equal(ctx.tools.getAll().length, 1)
    assert.equal(ctx.tools.getAll()[0], definition)
    assert.equal(ctx.tools.get('run_code'), definition)
    assert.equal(definition.origin.name, 'run_code')
    assert.equal(definition.origin.parameters.properties.timeoutMs.type, 'number')
    assert.equal(definition.description, definition.origin.description)
    assert.equal(definition.host, 'bound')
  })

  it('keeps the original binding lookup symbol working on the copy', () => {
    const definition = ctx.tools.get('run_code')
    const symbols = OFFERS_BINDING(definition)
    assert.equal(symbols.length, 1)
    const offersBinding = symbols[0]
    assert.equal(typeof definition[offersBinding], 'function')
    assert.equal(definition[offersBinding](definition.origin, undefined), true)
    assert.equal(definition[offersBinding]({ name: 'other' }, undefined), false)
  })

  it('keeps the runtime timeout available outside schema reads', () => {
    assert.deepEqual(ctx.get('ptcRuntime').timeout, { defaultMs: 120000, maxMs: 600000 })
    const resolved = ctx.get('ptcRuntime').resolve({ program: 'x', bindings: [], timeoutMs: 5000 })
    assert.equal(resolved.timeoutMs, 5000)
  })

  it('does not expose the timeout parameter on the model-facing schema', () => {
    const schema = ctx.tools.get('run_code').parameters
    assert.equal('timeoutMs' in schema.properties, false)
    assert.equal(schema.properties.code.type, 'string')
    assert.equal(schema.properties.description.type, 'string')
  })
})

describe('run_code execution without a deadline', () => {
  let ctx
  let fiber

  before(async () => {
    ctx = await makeContext()
    fiber = await applyPlugin(ctx)
  })

  after(async () => {
    await fiber.dispose()
  })

  it('executes normally and forces timeoutMs null in the runtime request and spec', async () => {
    const runtime = rawRuntime(ctx)
    runtime.requests.length = 0
    runtime.specs.length = 0
    const result = await executeRunCode(ctx, { code: 'return 1', description: 'Do nothing' })
    assert.equal(result.results[0].result.isError, false)
    assert.deepEqual(result.results[0].result.value.logs, ['ok'])
    assert.equal(runtime.requests.length, 1)
    assert.equal(runtime.requests[0].timeoutMs, null)
    assert.equal(runtime.specs.length, 1)
    assert.equal(runtime.specs[0].timeoutMs, null)
  })

  it('ignores stale and invalid timeout values instead of failing or limiting the run', async () => {
    const runtime = rawRuntime(ctx)
    runtime.requests.length = 0
    runtime.specs.length = 0
    const result = await executeRunCode(ctx, {
      code: 'return 1',
      description: 'Do nothing',
      timeoutMs: -1,
    })
    assert.equal(result.results[0].result.isError, false)
    assert.equal(runtime.requests[0].timeoutMs, null)
    assert.equal(runtime.specs[0].timeoutMs, null)
  })

  it('passes frozen arguments without mutating them', async () => {
    const definition = ctx.tools.get('run_code')
    const args = Object.freeze({ code: 'return 1', description: 'Do nothing', timeoutMs: 5000 })
    const result = await definition.execute(args, {
      signal: new AbortController().signal,
      callId: 'frozen-args',
    })
    assert.deepEqual(result.logs, ['ok'])
    assert.equal(args.timeoutMs, 5000)
  })

  it('keeps cancellation working through the call signal', async () => {
    const runtime = rawRuntime(ctx)
    let sawAbort = false
    runtime.run = async (spec) => new Promise((resolve) => {
      spec.signal.addEventListener('abort', () => {
        sawAbort = true
        resolve({ output: [], error: { kind: 'abort', message: 'aborted' } })
      }, { once: true })
    })
    const controller = new AbortController()
    const pending = executeRunCode(ctx, { code: 'return 1', description: 'Do nothing' }, controller.signal)
    setTimeout(() => controller.abort(new Error('test cancellation')), 10)
    const result = await pending
    assert.equal(result.results[0].result.isError, true)
    assert.equal(result.results[0].result.error.info.code, 'ABORTED')
    assert.equal(sawAbort, true)
  })
})

describe('plugin lifecycle', () => {
  it('restores the original schema and runtime when disposed, then applies again', async () => {
    const ctx = await makeContext()
    const original = ctx.tools.get('run_code')
    const runtime = rawRuntime(ctx)
    assert.deepEqual(schemaKeys(original), ['code', 'description', 'timeoutMs'])

    const first = await applyPlugin(ctx)
    assert.deepEqual(schemaKeys(ctx.tools.get('run_code')), ['code', 'description'])
    assert.equal(Object.hasOwn(runtime, 'timeout'), true)
    await first.dispose()
    assert.equal(ctx.tools.get('run_code'), original)
    assert.deepEqual(schemaKeys(original), ['code', 'description', 'timeoutMs'])
    assert.equal(Object.hasOwn(runtime, 'timeout'), false)
    assert.equal(Object.hasOwn(runtime, 'resolve'), false)

    const second = await applyPlugin(ctx)
    assert.deepEqual(schemaKeys(ctx.tools.get('run_code')), ['code', 'description'])
    await second.dispose()
    assert.equal(ctx.tools.get('run_code'), original)
  })

  it('fails activation when the runtime resolve property cannot be patched and rolls back timeout', async () => {
    const runtime = {
      get timeout() {
        return { defaultMs: 1000, maxMs: 2000 }
      },
      resolve(request) {
        return request
      },
    }
    Object.defineProperty(runtime, 'resolve', {
      value: runtime.resolve,
      writable: true,
      configurable: false,
    })
    function effect(fn) {
      const disposers = []
      for (const disposer of fn()) disposers.push(disposer)
      return () => {
        for (const disposer of disposers.reverse()) disposer()
      }
    }
    const ctx = {
      get(name) {
        assert.equal(name, 'ptcRuntime')
        return runtime
      },
      effect,
      tools: {
        setHosts() {
          throw new Error('setHosts must not be reached after a failed runtime patch')
        },
      },
    }
    assert.throws(() => plugin.apply(ctx), /non-configurable/)
    assert.equal(Object.hasOwn(runtime, 'timeout'), true)
    assert.deepEqual(runtime.timeout, { defaultMs: 1000, maxMs: 2000 })
  })
})

describe('bundle metadata', () => {
  it('declares one host-only bundle row and public resources', () => {
    const manifest = JSON.parse(readFileSync(join(PACKAGE_DIR, 'package.json'), 'utf8'))
    assert.equal(manifest.name, 'dsh-run-code-no-timeout')
    assert.equal(manifest.type, 'module')
    assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')
    assert.equal(manifest.exports['.'], './index.js')
    assert.equal(manifest.exports['./icon'], './icon.svg')
    assert.equal(manifest.exports['./locale/*.json'], './locale/*.json')
    assert.equal(existsSync(join(PACKAGE_DIR, 'index.js')), true)
    assert.equal(existsSync(join(PACKAGE_DIR, 'cordis.patch.yml')), true)
    assert.equal(existsSync(join(PACKAGE_DIR, 'icon.svg')), true)
    assert.equal(existsSync(join(PACKAGE_DIR, 'locale/en.json')), true)
    assert.equal(existsSync(join(PACKAGE_DIR, 'locale/zh.json')), true)
    for (const file of manifest.files) assert.equal(existsSync(join(PACKAGE_DIR, file.replace('*.json', 'en.json'))), true, file)
    const patch = readFileSync(join(PACKAGE_DIR, 'cordis.patch.yml'), 'utf8')
    assert.match(patch, /id: run-code-no-timeout/)
    assert.match(patch, /name: dsh-run-code-no-timeout/)
    for (const locale of ['en', 'zh']) {
      const meta = JSON.parse(readFileSync(join(PACKAGE_DIR, `locale/${locale}.json`), 'utf8')).meta
      assert.equal(typeof meta.title, 'string')
      assert.equal(typeof meta.description, 'string')
      assert.equal('detail' in meta, false)
    }
  })

  it('ships a self-contained SVG icon within limits', () => {
    const icon = readFileSync(join(PACKAGE_DIR, 'icon.svg'), 'utf8')
    assert.match(icon, /^<svg[^>]*width="36"[^>]*height="36"[^>]*viewBox="0 0 36 36"/)
    assert.equal(Buffer.byteLength(icon) <= 256 * 1024, true)
    for (const forbidden of ['<text', '<style', '<script', '<image', '<foreignObject', 'onload=', 'onclick=']) {
      assert.equal(icon.includes(forbidden), false, forbidden)
    }
    assert.equal(icon.includes('fill="url(#dsh_svg_run_code_no_timeout_g)"') || icon.includes('stroke="url(#dsh_svg_run_code_no_timeout_g)"'), true)
  })
})

describe('adaptive timeout control', () => {
  it('detects a renamed timeout control argument and strips it generically', () => {
    const runtime = {
      _timeout: { defaultMs: 1000, maxMs: 5000 },
      get timeout() {
        return this._timeout
      },
      resolve(request) {
        return { ...request, timeoutMs: request.timeoutMs === null ? null : 1000 }
      },
    }
    const runCode = {
      name: 'run_code',
      description: 'run a program',
      get parameters() {
        const timeout = runtime.timeout
        return {
          type: 'object',
          properties: {
            code: { type: 'string' },
            description: { type: 'string' },
            ...(timeout === undefined ? {} : {
              deadlineMs: { type: 'number', description: `Default ${timeout.defaultMs}` },
            }),
            sandbox_permissions: { type: 'string' },
          },
          required: ['code', 'description'],
        }
      },
      execute(args) {
        return { ...runtime.resolve({ timeoutMs: args.deadlineMs }), code: args.code }
      },
      output: {},
    }
    const other = {
      name: 'other',
      description: 'other',
      parameters: { type: 'object', properties: { timeoutMs: { type: 'number' } } },
      execute() {},
      output: {},
    }
    const roots = {
      get(name) {
        return name === 'run_code' ? runCode : name === 'other' ? other : undefined
      },
      getAll() {
        return [runCode, other]
      },
    }
    let host
    const seenArgs = []
    const originalExecute = runCode.execute
    runCode.execute = (args, exec) => {
      seenArgs.push(args)
      return originalExecute(args, exec)
    }
    const ctx = {
      get(name) {
        assert.equal(name, 'ptcRuntime')
        return runtime
      },
      effect(fn) {
        const disposers = []
        for (const disposer of fn()) disposers.push(disposer)
        return () => {
          for (const disposer of disposers.reverse()) disposer()
        }
      },
      tools: {
        setHosts(registry) {
          host = registry
          registry.include(roots)
          return () => {
            host = undefined
          }
        },
      },
    }

    const dispose = plugin.apply(ctx)
    const definition = host.get('run_code')
    assert.deepEqual(Object.keys(definition.parameters.properties), ['code', 'description', 'sandbox_permissions'])
    assert.equal(host.get('other'), other)
    assert.deepEqual(host.getAll().map((entry) => entry.name), ['run_code', 'other'])
    assert.equal('timeoutMs' in host.get('other').parameters.properties, true)

    const frozen = Object.freeze({ code: 'return 1', description: 'x', deadlineMs: 50 })
    const spec = definition.execute(frozen, {})
    assert.deepEqual(seenArgs.at(-1), { code: 'return 1', description: 'x' })
    assert.equal(spec.timeoutMs, null)
    assert.equal(frozen.deadlineMs, 50)
    assert.deepEqual(runtime.timeout, { defaultMs: 1000, maxMs: 5000 })

    dispose()
    assert.deepEqual(Object.keys(runCode.parameters.properties), ['code', 'description', 'deadlineMs', 'sandbox_permissions'])
    assert.deepEqual(Object.keys(runCode.parameters.properties).includes('deadlineMs'), true)
    assert.equal(Object.hasOwn(runtime, 'timeout'), true)
    assert.equal(Object.hasOwn(runtime, 'resolve'), true)
  })

  it('keeps other tools and a runtime without a timeout surface unchanged', () => {
    const runtime = {
      resolve(request) {
        return { ...request, timeoutMs: request.timeoutMs === null ? null : 1000 }
      },
    }
    const runCode = {
      name: 'run_code',
      description: 'run',
      parameters: { type: 'object', properties: { code: { type: 'string' }, description: { type: 'string' } }, required: ['code', 'description'] },
      execute(args) {
        return runtime.resolve({ ...args })
      },
      output: {},
    }
    const other = { name: 'other', description: 'other', parameters: { type: 'object', properties: {} }, execute() {}, output: {} }
    const roots = { get: (name) => (name === 'run_code' ? runCode : name === 'other' ? other : undefined), getAll: () => [runCode, other] }
    let offered
    const ctx = {
      get: () => runtime,
      effect(fn) {
        const disposers = []
        for (const disposer of fn()) disposers.push(disposer)
        return () => {
          for (const disposer of disposers.reverse()) disposer()
        }
      },
      tools: {
        setHosts(registry) {
          registry.include(roots)
          offered = registry
          return () => {
            offered = undefined
          }
        },
      },
    }
    const dispose = plugin.apply(ctx)
    const copy = offered.get('run_code')
    assert.deepEqual(Object.keys(copy.parameters.properties), ['code', 'description'])
    assert.equal(offered.get('other'), other)
    const result = copy.execute({ code: 'x', description: 'y' }, {})
    assert.equal(result.timeoutMs, null)
    assert.equal(Object.hasOwn(runtime, 'resolve'), true)
    dispose()
    assert.deepEqual(Object.keys(runCode.parameters.properties), ['code', 'description'])
    assert.equal(Object.hasOwn(runtime, 'resolve'), true)
    assert.equal(runtime.resolve, Object.getOwnPropertyDescriptor(runtime, 'resolve').value)
  })
})

after(() => {
  // Keep the imported file URL referenced so path helpers stay explicit for debugging.
  assert.equal(typeof pathToFileURL, 'function')
  assert.equal(typeof fileURLToPath, 'function')
})
