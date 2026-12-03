# Gemini native

Native Gemini Developer API adapter for DeepSeek Harness (DSH), using the Google Gen AI SDK. It adds the independent `gemini-native` provider and reuses the `GEMINI_API_KEY` credential reference. Requires DSH `>=0.2.2-rc.5 <0.3.0` and Node.js `>=22.19.0`.

## Install and select a model

In DSH **Plugins**, install a bundle from an absolute local package directory, a packed `.tgz` file, or the [.tgz release asset](https://github.com/sakikoTGW/dsh-gemini-native/releases/latest). For a source checkout, install its dependencies first with `npm install --ignore-scripts --legacy-peer-deps`. To make a local tarball, run `npm pack` and install the resulting package. Use the packaged release asset rather than GitHub's automatic source archive.

An agent with the Plugin Manager tool can install a downloaded package with:

```json
{"action":"install_bundle","target":"C:/packages/dsh-gemini-native-0.1.0.tgz"}
```

Replace that example path with the actual package location. Confirm that DSH reports the bundle as running; follow any restart instruction returned by the manager.

Save the API key in DSH credentials as `GEMINI_API_KEY`, or set `options.apiKeyRef` to an existing credential reference. Select **Gemini native** in the model picker. Keep keys out of configuration files, model overrides, and tool arguments. A different `baseURL` receives the credential and conversation content, so use an endpoint you trust.

## Models and capabilities

The Google Models API supplies discovered IDs, names, descriptions, and token limits. Its response does not provide per-model image modalities or a complete thinking-level menu. Those capabilities come from the packaged, versioned [pi-ai catalog](https://unpkg.com/@earendil-works/pi-ai@1.7.0/dist/providers/data/google.json), a custom catalog, or persistent overrides. Catalog entries are third-party metadata, not a guarantee of account access or current Google support.

Models with unknown input capabilities are hidden by default. Add a verified override to expose one, or explicitly enable `exposeUnknownModels` to show unknown models conservatively as text-only. Only configured reasoning efforts appear; effort names map to API values rather than being translated by an older pi-ai runtime. No selected effort and no configured default leaves Google's thinking setting unset. An absent effort menu does not mean thinking is disabled.

The adapter supports text responses, tool calls, and image input declared by model capabilities. Images require DSH's durable attachment service. Audio, video, generated images, and arbitrary native file input are not advertised.

## Configuration

Fields below live under the bundle row's `config.options`. Save changes through DSH's configuration editor; DSH reloads the adapter through its normal plugin lifecycle.

| Field | Default | Purpose |
| --- | --- | --- |
| `provider` / `displayName` | `gemini-native` / `Gemini native` | Independent provider ID and picker label. Use a unique provider ID. |
| `apiKeyRef` | `GEMINI_API_KEY` | DSH credential reference, not the key itself. |
| `baseURL` | `https://generativelanguage.googleapis.com/v1beta` | Gemini Developer API endpoint. |
| `capabilityCatalog` | empty | Use the bundled catalog; a nonempty value selects a local JSON file. Prefer an absolute path. |
| `modelOverrides` | `{}` | Capability overrides keyed by exact Google model ID. |
| `exposeUnknownModels` | `false` | Admit discovered models without known input metadata as text-only. |
| `catalogTtlMs` | `300000` | Discovery cache lifetime in milliseconds. |
| `discoveryTimeoutMs` / `discoveryMaxPages` | `15000` / `20` | Per-page deadline and pagination limit. |
| `requestTimeoutMs` / `maxRetries` | `180000` / `2` | Generation deadline and transport retry limit. |
| `requestImagePixelBudget` / `requestImageMaxBytes` | `4194304` / `1048576` | Per-image pixel target and encoded-image byte target. |
| `maxRequestImageBytes` / `maxRequestImages` | `20971520` / `50` | Total base64 image-data byte limit and image-count limit per request. |

A custom catalog uses `{"schemaVersion":1,"models":{...}}`. Each model entry or override may contain `name`, `description`, `source`, `input` (`["text"]` or `["text","image"]`), `contextWindow`, `maxTokens`, and `reasoning`. A reasoning rule has `parameter` (`thinkingLevel` or `thinkingBudget`), an `efforts` map from picker names to actual API strings or budgets, and optional `defaultEffort`. Verify these values against the target model. `reasoning: null` removes inherited reasoning metadata; it does not send a command to disable server-side thinking. Overrides replace matching top-level catalog fields.

## Model management tool

`gemini_native_models` exposes three actions:

- `{"action":"list"}` returns models and structured discovery errors, using the cache when valid.
- `{"action":"refresh"}` rereads the selected local capability catalog and refreshes Google discovery. It does not download a newer pi-ai catalog.
- `{"action":"configure","model":"MODEL_ID","capability":{"input":["text","image"]}}` saves an override through DSH. Replace `MODEL_ID` with a verified discovered ID and set only capabilities that model supports. Use `capability: null` to remove its override. This changes profile configuration; run it only when the user requests that change, then run `list` to inspect the reloaded catalog.

If the model list is empty, run `list` and inspect its `error`. Check the credential reference and API access for authentication failures; check `baseURL`, connectivity, timeouts, and pagination limits for discovery failures. A capability override does not grant access to a model. To regenerate the packaged metadata in a source checkout, run `npm run sync-catalog`; review changes before packing.

## Verification and license

Run `npm test`, `npm run check`, and `npm pack --dry-run` in a checkout. `npm run test:host` additionally exercises real DSH services when run in a DSH environment with host package access. An ASAR-packaged desktop installation needs its ASAR-capable Node runtime for host tests.

Verified with DSH `0.2.2-rc.5` and Google Gen AI SDK `3.7.0` on 2026-12-03:

- 55 host-runtime tests passed, with no failures or skips. Portable Node checks passed 51 tests and skipped the two checks requiring DSH.
- Google discovery returned 24 supported chat models for the test account.
- Live `gemini-4-hydrogen` and `gemini-4-neon` requests used native `xhigh`, identified a red image, called a tool, and replayed Google's thought signature in the next turn. The Neon check wrote the signed assistant history to disk and read it back before replay.

For an opt-in live check in a compatible DSH environment, set `DSH_GEMINI_LIVE_TEST=1` and run `npm run smoke:live`. This makes two billable Google requests using the saved credential reference and writes local evidence under the ignored `.test-artifacts/` directory. Optional `DSH_GEMINI_MODEL` selects an exact discovered model declaring image input and `xhigh`; `DSH_GEMINI_CREDENTIAL_REF` selects another saved credential reference. The script never accepts or prints a key.

The plugin was installed and active in the desktop profile. Rendered GUI/model-picker behavior was not browser-verified. Results reflect the tested account and model availability; CI does not call the live API.

Plugin code and original icon: [MIT](LICENSE). The generated capability metadata retains the upstream notice in [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES). This is an independent community plugin, not a Google product.

---

## 中文

这是通过 Google Gen AI SDK 接入 Gemini Developer API 的 DSH 插件。它注册独立的 `gemini-native` 模型提供方，默认复用凭据引用 `GEMINI_API_KEY`。要求 DSH `>=0.2.2-rc.5 <0.3.0`、Node.js `>=22.19.0`。

### 安装与使用

在 DSH **插件**页安装本地包目录、本地 `.tgz` 包，或 [GitHub Release](https://github.com/sakikoTGW/dsh-gemini-native/releases/latest) 中的 `.tgz` 附件。源码目录需先执行 `npm install --ignore-scripts --legacy-peer-deps`；执行 `npm pack` 可生成本地安装包。请使用打包好的 Release 附件，不要把 GitHub 自动生成的源码压缩包当作安装包。

也可以让有插件管理工具的 Agent 调用上面的 `install_bundle` 示例，将路径改为实际下载位置。安装后确认插件处于运行状态；若管理器提示重启，按返回的指引操作。

将 API key 保存到 DSH 凭据中的 `GEMINI_API_KEY`，或把 `options.apiKeyRef` 指向已有凭据引用，再在模型选择器中选择 **Gemini native**。不要把 key 放进配置、能力覆盖或工具参数。修改 `baseURL` 后，新地址会收到凭据和对话内容，请确认该地址可信。

### 模型能力与配置

模型 ID、名称、说明和 token 上限来自 Google Models API。图片支持和推理档位来自随包分发的版本化 pi-ai 能力目录、自定义目录或持久化覆盖；Google 的模型列表不提供这些完整信息。第三方目录不能保证账号权限或 Google 当前支持情况。

默认隐藏输入能力未知的模型。可添加已核实的覆盖；显式启用 `exposeUnknownModels` 则将未知模型按纯文本展示。推理档位按配置直接映射到 API 值。未选择档位且未配置默认档位时，不设置 Google 的 thinking 参数；没有档位菜单不代表关闭思考。

配置位于插件行的 `config.options`，字段、默认值和单位见上表。常用字段包括 `provider`、`displayName`、`apiKeyRef`、`baseURL`、`capabilityCatalog`、`modelOverrides` 和 `exposeUnknownModels`。其余字段控制缓存、分页、超时、重试和图片限额。通过 DSH 配置编辑器保存后，由插件生命周期重新加载 adapter。

自定义目录格式为 `{"schemaVersion":1,"models":{...}}`。模型项和覆盖支持 `name`、`description`、`source`、`input`、`contextWindow`、`maxTokens`、`reasoning`。`reasoning` 使用 `parameter`（`thinkingLevel` 或 `thinkingBudget`）、`efforts` 映射和可选的 `defaultEffort`；请按目标模型核实实际值。`reasoning: null` 删除继承的推理能力元数据，不会向服务器发送关闭思考的指令。覆盖按顶层字段替换。

插件处理文本回复、工具调用和已声明支持的图片输入；图片依赖 DSH 持久附件服务。未声明支持音频、视频、图片生成或任意原生文件输入。

### 模型管理与排错

`gemini_native_models` 的三个动作：

- `list`：返回模型和结构化发现错误，缓存有效时复用缓存。
- `refresh`：重读当前本地能力目录，并重新请求 Google 模型列表；不会下载新版 pi-ai 目录。
- `configure`：按精确模型 ID 保存能力覆盖。参数示例见上文，`capability: null` 删除覆盖。此操作修改当前 profile 配置，只在用户要求时调用，保存后再运行 `list` 查看重新加载的结果。

模型列表为空时先运行 `list` 查看 `error`。认证失败需检查凭据引用和 API 权限；发现失败需检查地址、网络、超时或分页上限。能力覆盖不能授予模型访问权限。源码目录可执行 `npm run sync-catalog` 重新生成随包目录，打包前应检查变更。

### 验证与许可

源码目录可执行 `npm test`、`npm run check`、`npm pack --dry-run`。`npm run test:host` 需在可解析 DSH 宿主包的环境中运行；桌面版若使用 ASAR 打包，还需使用支持 ASAR 的宿主 Node 运行时。

2026-12-03 已在 DSH `0.2.2-rc.5`、Google Gen AI SDK `3.7.0` 下完成：

- 宿主运行时测试 55 项通过，无失败、无跳过；普通 Node 测试 51 项通过，跳过 2 项依赖 DSH 的检查。
- 当前测试账号通过 Google API 发现 24 个受支持的聊天模型。
- `gemini-4-hydrogen` 与 `gemini-4-neon` 均完成原生 `xhigh`、红色图片识别、工具调用和下一轮 thought signature 回放。Neon 验证还将签名历史写入磁盘后重新读回。

可在兼容的 DSH 环境设置 `DSH_GEMINI_LIVE_TEST=1`，执行 `npm run smoke:live`。它使用已保存的凭据发出两次计费请求，把证据写入已忽略的 `.test-artifacts/` 目录；不会接收或打印 key。可用 `DSH_GEMINI_MODEL` 指定已发现且声明图片与 `xhigh` 能力的模型，用 `DSH_GEMINI_CREDENTIAL_REF` 指定其他凭据引用。

插件已安装到 desktop profile 并处于活动状态。尚未通过浏览器核验模型选择器的实际显示；结果限于已测试账号与当时可用的模型。CI 不调用真实 API。

插件代码和原创图标采用 [MIT 许可](LICENSE)。生成的能力数据保留上游声明，见 [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES)。本插件由社区独立开发，不是 Google 官方产品。
