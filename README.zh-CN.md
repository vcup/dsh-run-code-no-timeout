# dsh-run-code-no-timeout

一个仅宿主机运行的 DeepSeek Harness 插件：移除 `run_code` 的超时控件，让每次 `run_code` 程序执行都不受超时截止时间限制。

## 修改内容

- **模型可见的参数列表。** `run_code` 的参数列表不再包含超时控件（当前为 `timeoutMs`）；其余参数、描述和工具行为不变。
- **执行截止时间。** `run_code` 调用运行时时传入 `timeoutMs: null`，程序因此没有超时截止时间。
- **仍传入旧控件的调用。** 在 `run_code` 校验和执行之前会移除该参数，因此无效或过期的超时值不会导致调用失败，而是被忽略。
- **取消与其他工具。** 通过调用信号取消时，`run_code` 仍会停止；其他工具的参数、描述、自身超时以及嵌套工具的超时都不受影响。

## 兼容与自适应

插件不写死超时参数名。它会分别读取带超时能力与屏蔽超时能力时的 `run_code` 参数 schema，把只在前者出现的属性识别为超时控件。如果已安装的 PTC 注册表改了该控件的名称或结构，但仍由 `runtime.timeout` 派生，插件会自动移除并忽略新的属性。对 `run_code` 调用，运行时请求和解析后的执行规格始终强制为 `timeoutMs: null`。

已在 DSH `0.3.0-rc.3`、已安装的 Node PTC 运行时与 `dsh-tool-registry-ptc` 上测试。

限制：

- 只修改名称恰好为 `run_code` 的工具。如果 DSH 改名该工具，或替换 `ptcRuntime`/`resolve`/`timeout`，或移除 `tools.setHosts` 扩展点，需要更新插件。
- 使用调用作用域唯一的执行主机注册表槽位（`ctx.tools.setHosts`），因此不能与同一作用域内其他选择主机注册表的插件（例如 `tool-exec-host`）共存。
- 不修改 PTC 注册表、运行时源码或 profile 配置。
- 不添加浏览器 UI；是仅宿主机、无依赖、无构建步骤的 bundle。

## 安装与测试

通过 DSH Plugin Manager 将包目录作为 bundle 安装，或加入 profile。插件行为 `dsh-run-code-no-timeout`。

```sh
node --test test/*.test.mjs
```

测试使用已安装的 DSH 包（`@deepseek-ai/cordis`、`dsh-tools`、`dsh-tool-registry-ptc`、`dsh-ptc-runtime`、`dsh-session-data-persisted`、`dsh-session-projection`、`dsh-system-prompt`）。如安装路径不同，可将 `DSH_NODE_MODULES` 指向包含 `@deepseek-ai` 包的目录。
