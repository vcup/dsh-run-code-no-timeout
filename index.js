/**
 * Remove the timeout control from `run_code` and run every `run_code` call
 * without a deadline.
 *
 * The plugin composes with the installed PTC registry instead of editing it:
 * - It shadows the PTC runtime's `timeout` getter during schema reads, so the
 *   PTC registry omits whatever timeout control its parameter list currently
 *   derives from `runtime.timeout` (currently `timeoutMs`).
 * - It compares the schema with and without that surface to learn the current
 *   timeout control argument names instead of hard-coding them.
 * - It wraps `run_code` entries returned by the base tool root, removing those
 *   arguments from calls and forcing the runtime's `resolve` request and
 *   returned spec to `timeoutMs: null` while that `run_code` call executes.
 *
 * Other tools, their schemas and deadlines, and cancelling `run_code` through
 * its call signal are unchanged. The wrapper reads the selected root below any
 * execution host registry, so it does not occupy the scope's host registry
 * slot and composes with registries such as `tool-exec-host` (before DSH 0.4)
 * and `exec-host-policy` (from DSH 0.4).
 */
import { AsyncLocalStorage } from 'node:async_hooks'

/** Cordis plugin name. */
export const name = 'dsh-run-code-no-timeout'

/** Services this plugin needs before it activates. */
export const inject = ['tools', 'ptcRuntime']

/** Name of the model-facing program entry this plugin changes. */
const RUN_CODE_NAME = 'run_code'

/** Target runtime property whose presence controls the timeout schema. */
const TIMEOUT_PROPERTY = 'timeout'

/** Runtime method that resolves a run request into a run spec. */
const RESOLVE_METHOD = 'resolve'

/** Tools service method that resolves the root below any execution host registry. */
const SELECT_BASE_ROOT_METHOD = 'selectBaseRoot'

/** Cordis's symbol for the raw object behind a traceable service proxy. */
const CORDIS_ORIGINAL = Symbol.for('cordis.original')

/** Active runtime patches by raw runtime object. */
const runtimePatches = new WeakMap()

/** Active tools-service root lookup patches by raw tools object. */
const toolPatches = new WeakMap()

/** Error marker used for diagnostics that name the plugin as the failing owner. */
class RunCodeNoTimeoutError extends Error {
  /** @param message - actionable failure detail. */
  constructor(message) {
    super(`dsh-run-code-no-timeout: ${message}`)
    this.name = 'RunCodeNoTimeoutError'
  }
}

/**
 * Read one property descriptor through the prototype chain.
 * @param target - object to inspect.
 * @param key - property key.
 * @returns the nearest descriptor, or undefined when no prototype provides one.
 */
function findDescriptor(target, key) {
  for (let current = target; current !== null && current !== undefined; current = Object.getPrototypeOf(current)) {
    const descriptor = Reflect.getOwnPropertyDescriptor(current, key)
    if (descriptor !== undefined) return descriptor
  }
  return undefined
}

/**
 * Whether a value is a plain call-arguments record.
 * @param value - value to check.
 * @returns true for non-null, non-array objects.
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Replace one property with an own configurable property and return its
 * idempotent restore function.
 *
 * The property may be absent when `optional` is true; otherwise an absent
 * property, a non-configurable own property, or a missing extensibility for an
 * inherited property fails.
 * @param raw - object whose property is replaced.
 * @param key - property key.
 * @param make - creates the replacement descriptor from the original descriptor.
 * @param optional - whether an absent property is left alone.
 * @param subject - service label used in diagnostics.
 * @returns the installed flag and the idempotent restore function.
 * @throws RunCodeNoTimeoutError when the property cannot be replaced safely.
 */
function patchOwnProperty(raw, key, make, optional, subject) {
  const original = findDescriptor(raw, key)
  if (original === undefined) {
    if (optional) return { installed: false, restore: () => {} }
    throw new RunCodeNoTimeoutError(
      `${subject} does not provide ${JSON.stringify(String(key))}; expected the installed DSH contract`,
    )
  }
  const ownBefore = Reflect.getOwnPropertyDescriptor(raw, key)
  if (ownBefore?.configurable === false) {
    throw new RunCodeNoTimeoutError(
      `${subject} ${JSON.stringify(String(key))} is non-configurable, so it cannot be patched`,
    )
  }
  if (!Object.isExtensible(raw) && ownBefore === undefined) {
    throw new RunCodeNoTimeoutError(
      `${subject} ${JSON.stringify(String(key))} cannot be patched because the service object is not extensible`,
    )
  }
  const replacement = make(original)
  replacement.configurable = true
  if (replacement.enumerable === undefined) replacement.enumerable = original.enumerable ?? false
  Object.defineProperty(raw, key, replacement)
  let restored = false
  return {
    installed: true,
    restore() {
      if (restored) return
      restored = true
      if (ownBefore === undefined) delete raw[key]
      else Object.defineProperty(raw, key, ownBefore)
    },
  }
}

/**
 * Whether any active instance hides the runtime timeout for a schema read.
 * @param state - active runtime patch state.
 * @returns true while at least one instance is reading a schema.
 */
function hidesSchemaTimeout(state) {
  for (const instance of state.instances) {
    if (instance.schemaOmit.getStore() === true) return true
  }
  return false
}

/**
 * Whether any active instance is executing a `run_code` call without a deadline.
 * @param state - active runtime patch state.
 * @returns true while at least one instance runs `run_code`.
 */
function executesWithoutDeadline(state) {
  for (const instance of state.instances) {
    if (instance.executionNoDeadline.getStore() === true) return true
  }
  return false
}

/**
 * Remove one runtime patch instance, restoring both properties after the last one.
 * @param raw - raw runtime object.
 * @param state - active runtime patch state.
 * @param instance - instance to remove.
 */
function removeRuntimeInstance(raw, state, instance) {
  state.instances.delete(instance)
  if (state.instances.size > 0) return
  runtimePatches.delete(raw)
  state.resolveInstall.restore()
  state.timeoutInstall.restore()
}

/**
 * Install the timeout-removing runtime view for `run_code`.
 *
 * The returned disposer is idempotent and restores both runtime properties when
 * the last active instance is disposed. `schemaOmit` hides `runtime.timeout`
 * only during schema inspection; `executionNoDeadline` forces resolved run
 * requests and specs to `timeoutMs: null` during a `run_code` execution.
 * @param root - plugin context whose `ptcRuntime` service is patched.
 * @param schemaOmit - async-local flag for schema reads.
 * @param executionNoDeadline - async-local flag for `run_code` execution.
 * @returns the idempotent runtime restore function.
 */
function patchRuntime(root, schemaOmit, executionNoDeadline) {
  const runtime = root.get('ptcRuntime')
  if (runtime === undefined) {
    throw new RunCodeNoTimeoutError(
      'PTC runtime service is unavailable; load a PTC runtime provider before this plugin',
    )
  }
  const raw = runtime[CORDIS_ORIGINAL] ?? runtime
  const instance = { schemaOmit, executionNoDeadline }
  let state = runtimePatches.get(raw)
  if (state !== undefined) {
    state.instances.add(instance)
    return () => removeRuntimeInstance(raw, state, instance)
  }

  state = { raw, instances: new Set([instance]) }
  runtimePatches.set(raw, state)
  try {
    state.timeoutInstall = patchOwnProperty(raw, TIMEOUT_PROPERTY, (original) => ({
      get() {
        if (hidesSchemaTimeout(state)) return undefined
        if (typeof original.get === 'function') return Reflect.apply(original.get, this, [])
        return original.value
      },
    }), true, 'PTC runtime')
    state.resolveInstall = patchOwnProperty(raw, RESOLVE_METHOD, (original) => {
      const resolve = typeof original.get === 'function'
        ? Reflect.apply(original.get, raw, [])
        : original.value
      if (typeof resolve !== 'function') {
        throw new RunCodeNoTimeoutError(
          `PTC runtime ${JSON.stringify(RESOLVE_METHOD)} must be a function`,
        )
      }
      return {
        writable: true,
        value: function patchedResolve(request) {
          if (!executesWithoutDeadline(state)) {
            return Reflect.apply(resolve, this, [request])
          }
          const forceNoDeadline = (value) => (isRecord(value) ? { ...value, timeoutMs: null } : value)
          const forcedRequest = forceNoDeadline(request)
          const spec = Reflect.apply(resolve, this, [forcedRequest])
          return forceNoDeadline(spec)
        },
      }
    }, false, 'PTC runtime')
  } catch (error) {
    state.timeoutInstall?.restore()
    state.resolveInstall?.restore()
    runtimePatches.delete(raw)
    throw error
  }
  return () => removeRuntimeInstance(raw, state, instance)
}

/**
 * Remove one tools-service wrapper, restoring the base-root lookup after the last one.
 * @param raw - raw tools service object.
 * @param state - active tools patch state.
 * @param transform - wrapper to remove.
 */
function removeToolTransform(raw, state, transform) {
  const index = state.transforms.indexOf(transform)
  if (index === -1) return
  state.transforms.splice(index, 1)
  if (state.transforms.length > 0) return
  toolPatches.delete(raw)
  state.install.restore()
}

/**
 * Tell tool observers that the offered entries changed. `ctx.tools.setRoot()`
 * and `ctx.tools.setHosts()` emit this event, so the plugin emits it as well
 * when its wrapper starts or stops changing `run_code`.
 * @param ctx - plugin context that publishes the event.
 */
function notifyToolsChanged(ctx) {
  if (typeof ctx.emit === 'function') ctx.emit('tools/change')
}

/**
 * Wrap the base root so every `run_code` entry it offers is a stable copy
 * that omits and ignores its timeout control.
 *
 * The wrapper is installed on the tools service's base-root lookup, below any
 * execution host registry. A host registry therefore derives its own entries
 * from the already timeout-free copy and keeps its own argument and target
 * behavior.
 * @param schemaOmit - async-local flag for schema reads.
 * @param executionNoDeadline - async-local flag for `run_code` execution.
 * @returns a transform from the selected root view to its `run_code`-wrapped view.
 */
function createRootTransform(schemaOmit, executionNoDeadline) {
  const copies = new WeakMap()
  const wrapDefinition = (definition) => {
    if (definition === undefined || definition === null || definition.name !== RUN_CODE_NAME) {
      return definition
    }
    let copy = copies.get(definition)
    if (copy === undefined) {
      copy = createRunCodeDefinition(definition, schemaOmit, executionNoDeadline)
      copies.set(definition, copy)
    }
    return copy
  }
  return (root) => {
    if (root === undefined || root === null || typeof root.get !== 'function' || typeof root.getAll !== 'function') {
      throw new RunCodeNoTimeoutError('the selected tool root must provide get() and getAll()')
    }
    return {
      get(name, scope) {
        return wrapDefinition(root.get(name, scope))
      },
      getAll(scope) {
        return Array.from(root.getAll(scope), wrapDefinition)
      },
    }
  }
}

/**
 * Wrap the tools service's base-root lookup so it offers `run_code` copies.
 *
 * The wrapper does not select a root or a host registry, so another plugin can
 * still select an execution host registry in the same scope. Multiple active
 * instances share one lookup wrapper and restore the original lookup after the
 * last one is disposed.
 * @param tools - tools service, possibly a Cordis proxy.
 * @param transform - root transform to apply.
 * @returns the idempotent restore function for this transform.
 * @throws RunCodeNoTimeoutError when the service cannot be wrapped safely.
 */
function patchToolsService(tools, transform) {
  if (tools === undefined || tools === null) {
    throw new RunCodeNoTimeoutError('tools service is unavailable; load a tool registry before this plugin')
  }
  const raw = tools[CORDIS_ORIGINAL] ?? tools
  let state = toolPatches.get(raw)
  if (state !== undefined) {
    state.transforms.push(transform)
    return () => removeToolTransform(raw, state, transform)
  }

  const original = findDescriptor(raw, SELECT_BASE_ROOT_METHOD)
  if (original === undefined) {
    throw new RunCodeNoTimeoutError(
      `the tools service does not provide ${JSON.stringify(SELECT_BASE_ROOT_METHOD)}; expected the installed DSH tools contract`,
    )
  }
  if (typeof original.get !== 'function' && typeof original.value !== 'function') {
    throw new RunCodeNoTimeoutError(
      `the tools service ${JSON.stringify(SELECT_BASE_ROOT_METHOD)} must be a function`,
    )
  }
  state = { raw, transforms: [transform] }
  try {
    state.install = patchOwnProperty(raw, SELECT_BASE_ROOT_METHOD, (descriptor) => {
      const readOriginal = (self) => (typeof descriptor.get === 'function'
        ? Reflect.apply(descriptor.get, self, [])
        : descriptor.value)
      return {
        writable: true,
        value: function patchedSelectBaseRoot(scope) {
          const base = readOriginal(this)
          if (typeof base !== 'function') {
            throw new RunCodeNoTimeoutError(
              `the tools service ${JSON.stringify(SELECT_BASE_ROOT_METHOD)} must be a function`,
            )
          }
          let root = Reflect.apply(base, this, [scope])
          for (const current of state.transforms) root = current(root, scope)
          return root
        },
      }
    }, false, 'tools service')
  } catch (error) {
    toolPatches.delete(raw)
    throw error
  }
  toolPatches.set(raw, state)
  return () => removeToolTransform(raw, state, transform)
}

/**
 * Wrap the model-facing `run_code` definition offered by the selected root.
 *
 * The copy keeps the original prototype, descriptors, getters, callbacks, and
 * symbols. Its `parameters` getter reads the original definition's schema while
 * `schemaOmit` is active, hiding the timeout control; its `execute` wrapper
 * removes the timeout control arguments from the frozen call arguments and
 * enables `executionNoDeadline` for the whole original execution.
 * @param definition - original `run_code` definition.
 * @param schemaOmit - async-local flag for schema reads.
 * @param executionNoDeadline - async-local flag for execution.
 * @returns a stable copy of `run_code` that omits and ignores its timeout control.
 */
function createRunCodeDefinition(definition, schemaOmit, executionNoDeadline) {
  const descriptors = Object.getOwnPropertyDescriptors(definition)
  const parametersDescriptor = descriptors.parameters
  if (parametersDescriptor === undefined) {
    throw new RunCodeNoTimeoutError(
      'run_code definition does not expose parameters; cannot identify its timeout control',
    )
  }
  if (typeof definition.execute !== 'function') {
    throw new RunCodeNoTimeoutError('run_code definition does not expose execute')
  }

  const originalParametersGetter = typeof parametersDescriptor.get === 'function' ? parametersDescriptor.get : undefined
  const originalParametersValue = parametersDescriptor.value
  const originalExecute = definition.execute
  const originalOffersBinding = Object.getOwnPropertySymbols(definition)
    .filter((symbol) => typeof definition[symbol] === 'function')
    .map((symbol) => [symbol, definition[symbol]])

  /**
   * Read the current run_code parameters schema, with the timeout surface
   * hidden when requested. Calling the original getter this way keeps the
   * symbol/copy's provider state unchanged and lets the PTC registry format the
   * schema exactly as it normally does.
   * @param hideTimeout - whether runtime.timeout should appear absent.
   * @returns the original definition's parameter schema.
   */
  const readSchema = (hideTimeout) => {
    const read = () => originalParametersGetter === undefined
      ? originalParametersValue
      : Reflect.apply(originalParametersGetter, definition, [])
    return hideTimeout ? schemaOmit.run(true, read) : read()
  }

  /**
   * Discover the timeout control argument names currently present in
   * run_code's schema by comparing the normal schema with the schema the PTC
   * registry builds when `runtime.timeout` is absent. This follows the
   * registry's current parameter naming instead of hard-coding `timeoutMs`.
   * @returns property names that appear only while the runtime exposes a timeout.
   */
  const timeoutArgumentNames = () => {
    const normal = readSchema(false)
    const withoutTimeout = readSchema(true)
    const normalProperties = isRecord(normal?.properties) ? normal.properties : {}
    const hiddenProperties = isRecord(withoutTimeout?.properties) ? withoutTimeout.properties : {}
    return Object.keys(normalProperties).filter((key) => !Object.hasOwn(hiddenProperties, key))
  }

  /**
   * Remove discovered timeout control arguments from a call. The pipeline's
   * arguments are frozen, so removal creates a new frozen object instead of
   * mutating the input. Calls without such keys keep their original object.
   * @param args - losslessly snapshotted call arguments.
   * @param names - timeout control argument names.
   * @returns arguments without those keys.
   */
  const stripTimeoutArguments = (args, names) => {
    if (!isRecord(args) || names.length === 0) return args
    const present = names.filter((key) => Object.hasOwn(args, key))
    if (present.length === 0) return args
    const next = { ...args }
    for (const key of present) delete next[key]
    return Object.freeze(next)
  }

  descriptors.parameters = {
    enumerable: parametersDescriptor.enumerable ?? true,
    configurable: true,
    get() {
      return readSchema(true)
    },
  }
  descriptors.execute = {
    enumerable: true,
    configurable: true,
    writable: false,
    value: function execute(args, exec) {
      const timeoutNames = timeoutArgumentNames()
      const stripped = stripTimeoutArguments(args, timeoutNames)
      return executionNoDeadline.run(true, () => Reflect.apply(originalExecute, definition, [stripped, exec]))
    },
  }
  // A copy must still count as the original entry for binding-lookup channels
  // such as the PTC registry's `visible` check. Keep every function symbol while
  // making it recognize the original definition as the same entry.
  for (const [symbol, originalFunction] of originalOffersBinding) {
    descriptors[symbol] = {
      enumerable: true,
      configurable: true,
      writable: false,
      value: function offersBinding(entry, ...rest) {
        if (entry === definition) return true
        return Reflect.apply(originalFunction, this, [entry, ...rest])
      },
    }
  }
  descriptors.origin = {
    enumerable: true,
    configurable: true,
    writable: false,
    value: definition,
  }

  const copy = Object.create(Object.getPrototypeOf(definition), descriptors)
  return copy
}

/**
 * Patch the PTC runtime and wrap the tools service's base-root lookup so
 * `run_code` loses its timeout control for this plugin's lifetime.
 * @param ctx - plugin context; `ptcRuntime` and `tools` are injected.
 * @returns the effect disposer that removes the wrapper and restores the runtime.
 */
export function apply(ctx) {
  const schemaOmit = new AsyncLocalStorage()
  const executionNoDeadline = new AsyncLocalStorage()

  return ctx.effect(function* () {
    const restoreRuntime = patchRuntime(ctx, schemaOmit, executionNoDeadline)
    let restoreTools
    try {
      restoreTools = patchToolsService(ctx.tools, createRootTransform(schemaOmit, executionNoDeadline))
    } catch (error) {
      restoreRuntime()
      throw error
    }
    yield () => {
      try {
        restoreTools()
        restoreRuntime()
      } finally {
        notifyToolsChanged(ctx)
      }
    }
    notifyToolsChanged(ctx)
  }, 'dsh-run-code-no-timeout')
}
