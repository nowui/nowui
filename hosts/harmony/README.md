# HarmonyOS 正文与单行输入宿主

面向 Stage 模型、ArkUI 状态管理 V2，使用 API 23 起提供的 `UIContext.getWindowId()`。按应用架构编译 `nowui-client` 静态库和 `src/main/c/text_plan.c`，包含 `crates/client/include`，与系统 `libace_napi.z.so` 链接为 `libnowui_harmony.so`。将同名本地类型包指向 `src/main/c/types/libnowui_harmony`，把 `src/main/ets` 的模块纳入应用。

在 UI 线程按以下顺序接入。

1. 每个 `WindowStage` 只建立一个 `StageHost(stage, installed, publish)`，由所属 UIAbility 持有。本窗 UIContext 可用后调用这次实例的 `start()`。更换主窗或重新加载 UI 实例前先关闭旧宿主。迟到的加载回调不能另建宿主。
2. `installed` 同步返回受信安装方当前批准的 `Installation`，失效时返回 `undefined`。代次是非零且不可复用的无符号 64 位 `bigint`。清单 SHA-256、构建、SDK 和主题均为 64 位小写十六进制字符串。批准必须独立于候选。换装或收回时立即调用 `host.withdraw()`。
3. `publish` 交付本窗当前可展示状态和逻辑尺寸。首次可见通知前不展示，窗口大小、密度、显示器和自由窗口状态单独更新。应用前后台通过 `host.application(active)` 传入，只限制交互。可展示次数不作业务曝光依据。
4. 本窗可展示时，正文页使用 `TextPage({ texts: host.texts })`，读取前取 `host.texts.begin()`。单行输入页须在前台取 `host.beginInput()`。文件就绪后调用一次取到的函数，依次传入清单和页块的完整 `Uint8Array`，调用期间不可修改或共享写入。正文返回布尔值，输入返回本次 `mount` 或失效时的 `undefined`。核验错误抛出异常。隐藏、撤回或关窗后重新展示须重新核准。
5. 在 `onWindowStageWillDestroy(stage)` 调用原实例的 `close(stage)`。关窗先停止交付并清空正文，再逐个解绑原订阅。解绑失败会抛出异常，保留原实例再次关闭只清理剩余项。

为每个 `mount` 新建一个 `InputPage({ mount })`。原编辑器存在时禁止直接替换。组字、光标、选区和撤销留在原控件，仅在预览为空且偏移为 `-1` 时向同页正文回显完整文字。缺少明确确认信号时保留上一次正文。窗口或 UI 实例归属无法确认时停止交付。
