# Android 静态正文宿主

将本目录的 Kotlin 源码纳入 Android Views 应用。当前入口使用 API 34 及以上的预测返回回调，窗口须采用边到边布局并启用系统返回回调。正文根视图独占系统栏、缺口和输入法的边距，外围不要再加同一份边距。

按应用的每个 ABI 构建 `nowui-client` 的 Rust 静态库，并用同架构 NDK 编译 `src/main/c/text_plan.c`，包含路径为 `crates/client/include`。与静态库链接成 `libnowui_android.so`。压缩时保留 JNI 入口的类名和方法名。

```proguard
-keep class nowui.android.TextReader { native <methods>; }
```

每个窗口继承 `TextActivity`，从独立批准的安装记录提供 `currentInstallation()`。该方法同步读取当前记录，失效返回 `null`。在主线程调用 `mountTexts` 并传入完整清单和唯一页块。调用前由宿主完成文件读取，调用期间不得修改字节。核验失败会抛出异常，原页保持原状。不得直接从候选清单推导批准。

切换安装或撤销时，在主线程同步调用 `withdrawTexts()`，即使应用处于后台也要撤下原页。重新创建 Activity 后重新核准并挂载。手势取消复原位移，确认后关闭本窗口。此入口只处理直接正文，不接导航、编辑或列表任务。
