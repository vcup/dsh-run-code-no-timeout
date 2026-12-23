# dsh-run-code-no-timeout

A host-only DeepSeek Harness plugin that removes the timeout control from `run_code` and runs every `run_code` program without a timeout deadline.

## What it changes

- **Model-visible schema.** The `run_code` parameter list no longer contains its timeout control (currently `timeoutMs`). Other parameters, the description, and the tool's behavior are unchanged.
- **Execution deadline.** `run_code` resolves its runtime request with `timeoutMs: null`, so the execution runtime runs the program without a timeout deadline.
- **Calls that still pass the control.** The timeout argument is removed from the call before `run_code` validates or executes it. Invalid or stale timeout values therefore do not fail a call; they are ignored.
- **Cancellation and other tools.** Aborting a call through its signal still stops `run_code`. Other tools, their schemas, their deadlines, and nested tool timeouts are not changed.

## Compatibility and adaptation

The plugin does not hard-code the timeout parameter name. It reads the `run_code` parameter schema with and without the runtime's timeout surface and treats the property that disappears as the timeout control. When the installed PTC registry names or structures that control differently while still deriving it from `runtime.timeout`, the plugin removes and ignores the new property automatically. The runtime request and resolved spec are always forced to `timeoutMs: null` for `run_code` calls.

Tested against DSH `0.3.0-rc.3` with the installed Node PTC runtime and `dsh-tool-registry-ptc`.

Limitations:

- Changes only the exact tool name `run_code`. Renaming the tool, replacing `ptcRuntime`/`resolve`/`timeout`, or removing the `tools.setHosts` seam requires a plugin update.
- Uses the single execution-host registry slot of the calling scope (`ctx.tools.setHosts`). It cannot be combined with another plugin that selects a host registry in the same scope, such as `tool-exec-host`.
- The plugin does not modify the PTC registry, runtime source, or profile configuration.
- No browser UI is added; it is a host-only bundle with no dependencies or build step.

## Install and test

Install the package directory as a bundle through DSH Plugin Manager, or add it to a profile. The row is `dsh-run-code-no-timeout`.

```sh
node --test test/*.test.mjs
```

The tests use the installed DSH packages (`@deepseek-ai/cordis`, `dsh-tools`, `dsh-tool-registry-ptc`, `dsh-ptc-runtime`, `dsh-session-data-persisted`, `dsh-session-projection`, `dsh-system-prompt`). Set `DSH_NODE_MODULES` to the directory containing `@deepseek-ai` packages if it is not the default installation path.
