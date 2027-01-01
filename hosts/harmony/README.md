# HarmonyOS 静态正文宿主

面向 Stage 模型、ArkUI 状态管理 V2。按应用架构编译 `nowui-client` 静态库和 `src/main/c/text_plan.c`，包含 `crates/client/include`，与系统 `libace_napi.z.so` 链接为 `libnowui_harmony.so`。将同名本地类型包指向 `src/main/c/types/libnowui_harmony`，把 `src/main/ets` 中的两个模块纳入应用。

在 UI 线程按以下顺序接入。

1. 每个 `WindowStage` 只建立一个 `StageHost(stage, installed, publish)`，由所属 UIAbility 持有。恢复或更换主窗时先关闭旧宿主。让当前页使用 `TextPage({ texts: host.texts })`，本窗 UIContext 可用后调用这次实例的 `start()`。迟到的加载回调不能另建宿主。
2. `installed` 同步返回受信安装方当前批准的 `Installation`，失效时返回 `undefined`。代次是非零且不可复用的无符号 64 位 `bigint`。清单 SHA-256、构建、SDK 和主题均为 64 位小写十六进制字符串。批准必须独立于候选。换装或收回时立即调用 `host.texts.withdraw()`。
3. `publish` 交付本窗当前可展示状态和逻辑尺寸。首次可见通知前不展示，窗口大小、密度、显示器和自由窗口状态单独更新。应用前后台通过 `host.application(active)` 传入，只限制交互。可展示次数不作业务曝光依据。
4. 本窗可展示时，在读取文件前先保存 `const accept = host.texts.begin()`。文件就绪后调用一次 `accept(manifest, page)`，两个参数均为完整的 `Uint8Array`，调用期间不可修改或共享写入。返回 `false` 表示该次交付已失效，核验错误抛出异常。后发读取、隐藏、撤回和关窗均使旧回调失效。重新显示须重新核准。
5. 在 `onWindowStageWillDestroy(stage)` 调用原实例的 `close(stage)`。关窗先停止交付并清空正文，再逐个解绑原订阅。解绑失败会抛出异常，保留原实例再次关闭只清理剩余项。

当前只接受单页直接正文。公开入口不解析源清单，不传递原生句柄。窗口包装对象变化或无法确认归属时停止交付。
