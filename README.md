# dsh-run-code-no-timeout

A host-only DeepSeek Harness plugin that removes the timeout control from `run_code` and runs every `run_code` program without a timeout deadline.

## What it changes

- **Model-visible schema.** The `run_code` parameter list no longer contains its timeout control (currently `timeoutMs`). Other parameters, the description, and the tool's behavior are unchanged.
- **Execution deadline.** `run_code` resolves its runtime request with `timeoutMs: null`, so the execution runtime runs the program without a timeout deadline.
- **Calls that still pass the control.** The timeout argument is removed from the call before `run_code` validates or executes it. Invalid or stale timeout values therefore do not fail a call; they are ignored.
- **Cancellation and other tools.** Aborting a call through its signal still stops `run_code`. Other tools, their schemas, their deadlines, and nested tool timeouts are not changed.

## Composition with execution hosts

The plugin does not select a tool host registry and does not use `ctx.tools.setHosts()`. It wraps the selected tool root below any execution-host registry, so the execution-host policy plugin (`tool-exec-host` before DSH 0.4, `exec-host-policy` from 0.4) can select its registry in the same scope and both plugins apply their changes:

- Load order does not matter: loading this plugin before or after the execution-host policy plugin produces the same `run_code` entry.
- In the `parameter` style, `run_code` keeps the host argument of the execution-host policy plugin while its timeout control is gone.
- In the `switch` style, `run_code` keeps its host binding and loses only the timeout control.
- Other tools and other execution-host behavior, including host validation, stay unchanged.
- Disposing this plugin restores the timeout control while the execution-host policy plugin remains active; disposing the execution-host policy plugin leaves this plugin's change in place.

The plugin also emits `tools/change` when it starts and stops changing `run_code`, so observers refresh their view of the offered entries.

## Compatibility and adaptation

The plugin does not hard-code the timeout parameter name. It reads the `run_code` parameter schema with and without the runtime's timeout surface and treats the property that disappears as the timeout control. When the installed PTC registry names or structures that control differently while still deriving it from `runtime.timeout`, the plugin removes and ignores the new property automatically. The runtime request and resolved spec are always forced to `timeoutMs: null` for `run_code` calls.

Tested against DSH `0.3.0-rc.5` and `0.4.0-rc.1` with the installed Node PTC runtime, `dsh-tool-registry-ptc`, `dsh-tool-registry-native`, and the execution-host policy plugin (`dsh-tool-exec-host` on 0.3, `dsh-exec-host-policy` on 0.4).

Limitations:

- Changes only the exact tool name `run_code`. Renaming the tool, or replacing the `ptcRuntime`/`resolve`/`timeout` contract or the `tools` service's base-root lookup (`selectBaseRoot`), requires a plugin update. A missing or non-configurable seam fails activation with an actionable error and rolls back the runtime change.
- Uses internal DSH seams (`tools` service `selectBaseRoot`, `ptcRuntime.timeout`, and `ptcRuntime.resolve`) rather than a public extension point. They are verified against the tested DSH versions and may change in a later release.
- Forces the `timeoutMs` field of the runtime request and resolved spec. A runtime that renames that field would need a plugin update.
- The plugin does not modify the PTC registry, runtime source, or profile configuration.
- No browser UI is added; it is a host-only bundle with no dependencies or build step.

## Install and test

Install the package directory as a bundle through DSH Plugin Manager, or add it to a profile. The row is `dsh-run-code-no-timeout`.

```sh
node --test test/*.test.mjs
```

The tests use the installed DSH packages (`@deepseek-ai/cordis`, `dsh-tools`, `dsh-tool-registry-ptc`, `dsh-tool-registry-native`, `dsh-tool-exec-host` or `dsh-exec-host-policy`, `dsh-fs-local`, `dsh-working-directory`, `dsh-ptc-runtime`, `dsh-session-data-persisted`, `dsh-session-projection`, `dsh-system-prompt`). Set `DSH_NODE_MODULES` to the directory containing `@deepseek-ai` packages if it is not the default installation path.
