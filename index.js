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
 * - It wraps the `run_code` definition in the execution host registry, removing
 *   those arguments from calls and forcing the runtime's `resolve` request and
 *   returned spec to `timeoutMs: null` while that `run_code` call executes.
 *
 * Other tools, their schemas and deadlines, and cancelling `run_code` through
 * its call signal are unchanged.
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

/** Cordis's symbol for the raw object behind a traceable service proxy. */
const CORDIS_ORIGINAL = Symbol.for('cordis.original')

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
 * Temporarily patch one runtime property on its raw target and return an
 * idempotent restore function.
 *
 * The property is installed as an own configurable property on the raw target,
 * preserving the original accessor or value behind the wrapper. If installing a
 * later property fails, earlier properties are restored before the error is
 * rethrown.
 * @param raw - raw runtime object, not its Cordis proxy.
 * @param key - property to replace.
 * @param make - creates the replacement descriptor from the original descriptor.
 * @param optional - whether an absent property is left alone instead of failing.
 * @returns a restore function that reinstalls the original own descriptor or deletes the own override.
 * @throws RunCodeNoTimeoutError when the property cannot be overridden safely.
 */
function patchRuntimeProperty(raw, key, make, optional = false) {
  if (!Object.isExtensible(raw)) {
    throw new RunCodeNoTimeoutError(
      `PTC runtime ${JSON.stringify(String(key))} cannot be patched because the runtime object is not extensible`,
    )
  }
  const original = findDescriptor(raw, key)
  if (original === undefined) {
    if (optional) return () => {}
    throw new RunCodeNoTimeoutError(
      `PTC runtime does not provide ${JSON.stringify(String(key))}; expected the installed PTC runtime contract`,
    )
  }
  const ownBefore = Reflect.getOwnPropertyDescriptor(raw, key)
  if (ownBefore?.configurable === false) {
    throw new RunCodeNoTimeoutError(
      `PTC runtime ${JSON.stringify(String(key))} is non-configurable, so the timeout behavior cannot be changed`,
    )
  }
  const replacement = make(original)
  replacement.configurable = true
  if (replacement.enumerable === undefined) replacement.enumerable = original.enumerable ?? false
  Object.defineProperty(raw, key, replacement)
  let restored = false
  return () => {
    if (restored) return
    restored = true
    if (ownBefore === undefined) delete raw[key]
    else Object.defineProperty(raw, key, ownBefore)
  }
}

/**
 * Install the timeout-removing runtime view for `run_code`.
 *
 * The returned disposer is idempotent and restores both runtime properties.
 * `schemaOmit` hides `runtime.timeout` only during schema inspection;
 * `executionNoDeadline` forces resolved run requests and specs to
 * `timeoutMs: null` during a `run_code` execution.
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

  const restoreTimeout = patchRuntimeProperty(raw, TIMEOUT_PROPERTY, (original) => ({
    get() {
      if (schemaOmit.getStore() === true) return undefined
      if (typeof original.get === 'function') return Reflect.apply(original.get, this, [])
      return original.value
    },
  }), true)

  let restoreResolve
  try {
    restoreResolve = patchRuntimeProperty(raw, RESOLVE_METHOD, (original) => {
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
          if (executionNoDeadline.getStore() !== true) {
            return Reflect.apply(resolve, this, [request])
          }
          const forceNoDeadline = (value) => (isRecord(value) ? { ...value, timeoutMs: null } : value)
          const forcedRequest = forceNoDeadline(request)
          const spec = Reflect.apply(resolve, this, [forcedRequest])
          return forceNoDeadline(spec)
        },
      }
    })
  } catch (error) {
    restoreTimeout()
    throw error
  }

  let restored = false
  return () => {
    if (restored) return
    restored = true
    restoreResolve()
    restoreTimeout()
  }
}

/**
 * Wrap the model-facing `run_code` definition that a host registry offers.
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
 * Tool host registry that offers every root tool unchanged except `run_code`,
 * which it offers as a stable copy that omits and ignores timeout controls.
 */
class RunCodeNoTimeoutHosts {
  /**
   * @param schemaOmit - async-local flag hiding the timeout schema surface.
   * @param executionNoDeadline - async-local flag forcing `run_code` to have no deadline.
   */
  constructor(schemaOmit, executionNoDeadline) {
    this.schemaOmit = schemaOmit
    this.executionNoDeadline = executionNoDeadline
    /** @type {{ get: Function, getAll: Function } | undefined} */
    this.view = undefined
    /** @type {WeakMap<object, object>} */
    this.offered = new WeakMap()
  }

  /**
   * @throws Error always: this host registry owns no tools and only rewrites included root entries.
   */
  register() {
    throw new RunCodeNoTimeoutError(
      'a run_code timeout host registry has no tools of its own; register tools through ctx.tools',
    )
  }

  /**
   * Include the roots view once; `ctx.tools.setHosts()` supplies it.
   * @param roots - root view supplying entries for each viewing scope.
   * @returns the disposer that removes this inclusion.
   * @throws Error when a view is already included.
   */
  include(roots) {
    if (this.view !== undefined) {
      throw new RunCodeNoTimeoutError('a run_code timeout host registry includes one roots view')
    }
    if (roots === null || typeof roots !== 'object' || typeof roots.get !== 'function' || typeof roots.getAll !== 'function') {
      throw new RunCodeNoTimeoutError('included roots view must provide get() and getAll()')
    }
    const view = roots
    this.view = view
    return () => {
      if (this.view === view) this.view = undefined
    }
  }

  /**
   * Offer one root definition, preserving unrelated identities and caching the
   * single copy used for `run_code`.
   * @param definition - root definition.
   * @returns the offered definition.
   */
  offer(definition) {
    if (definition.name !== RUN_CODE_NAME) return definition
    let copy = this.offered.get(definition)
    if (copy === undefined) {
      copy = createRunCodeDefinition(definition, this.schemaOmit, this.executionNoDeadline)
      this.offered.set(definition, copy)
    }
    return copy
  }

  /** @param name - entry name. @param scope - viewing scope. @returns the offered entry. */
  get(name, scope) {
    const definition = this.view?.get(name, scope)
    return definition === undefined ? undefined : this.offer(definition)
  }

  /** @param scope - viewing scope. @returns offered entries in root order. */
  getAll(scope) {
    const definitions = this.view?.getAll(scope) ?? []
    return definitions.map((definition) => this.offer(definition))
  }
}

/**
 * Patch the PTC runtime and select the `run_code` timeout-removing host registry
 * for this plugin's lifetime.
 * @param ctx - plugin context; `ptcRuntime` and `tools` are injected.
 * @returns the effect disposer that removes the host registry and restores the runtime.
 */
export function apply(ctx) {
  const schemaOmit = new AsyncLocalStorage()
  const executionNoDeadline = new AsyncLocalStorage()

  return ctx.effect(function* () {
    const restoreRuntime = patchRuntime(ctx, schemaOmit, executionNoDeadline)
    yield restoreRuntime
    const hosts = new RunCodeNoTimeoutHosts(schemaOmit, executionNoDeadline)
    const removeHosts = ctx.tools.setHosts(hosts)
    yield removeHosts
  }, 'dsh-run-code-no-timeout')
}
