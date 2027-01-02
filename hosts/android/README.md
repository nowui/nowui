# Android Views 宿主

将本目录的 Kotlin 源码纳入 Android Views 应用。当前入口使用 API 34 及以上的预测返回回调，窗口须采用边到边布局并启用系统返回回调。正文根视图独占系统栏、缺口和输入法的边距，外围不要再加同一份边距。

## 按 ABI 链接

应用通过 CMake 3.22 或更高版本使用本目录的 `CMakeLists.txt`。由构建方为选定的每个 ABI 独立提供同版 Rust 静态库，放在 `<NOWUI_CLIENT_ROOT>/<ABI>/libnowui_client.a`。设置 `NOWUI_CLIENT_ROOT` 为绝对目录。CMake 不下载工具、不构建 Rust，也不从其他架构寻找替代品。

| Android ABI | Rust 目标 |
| --- | --- |
| arm64-v8a | aarch64-linux-android |
| armeabi-v7a | armv7-linux-androideabi |
| x86 | i686-linux-android |
| x86_64 | x86_64-linux-android |

在仓库根目录，已配置对应 NDK、CMake、Ninja 及 Rust 目标时，可按下例构建 arm64-v8a。每个 ABI 使用独立的构建目录。

```sh
NOWUI_CLIENT_ROOT="$PWD/target/android/rust"
cargo rustc --locked --release -p nowui-client --lib --target aarch64-linux-android --crate-type staticlib
mkdir -p "$NOWUI_CLIENT_ROOT/arm64-v8a"
cp target/aarch64-linux-android/release/libnowui_client.a "$NOWUI_CLIENT_ROOT/arm64-v8a/"
cmake -S hosts/android -B target/android/arm64-v8a -G Ninja \
  -DCMAKE_TOOLCHAIN_FILE="$ANDROID_NDK_HOME/build/cmake/android.toolchain.cmake" \
  -DANDROID_ABI=arm64-v8a -DANDROID_PLATFORM=android-34 \
  -DNOWUI_CLIENT_ROOT="$NOWUI_CLIENT_ROOT"
cmake --build target/android/arm64-v8a --target nowui_android
```

配置时缺库即停止。链接前用 NDK 的 LLVM 工具核对完整归档中每个成员的 ELF 架构，空包、薄归档及混合架构均拒绝。此检查无法证明产物来源、Android API 兼容性或版本。构建方仍须核实这些条件。NDK 负责将 JNI 桥和静态库链接为 `libnowui_android.so`，应用须逐 ABI 核对最终包内的共享库，压缩时保留 JNI 入口的类名和方法名。

```proguard
-keep class nowui.android.TextReader { native <methods>; }
-keep class nowui.android.InputReader { native <methods>; }
-keep class nowui.android.ListReader { native <methods>; }
-keep class nowui.android.InstantReader { native <methods>; }
```

## 窗口接入

每个窗口继承 `TextActivity`，从独立批准的安装记录提供 `currentInstallation()`。该方法同步读取当前记录，失效返回 `null`。在主线程调用对应的挂载方法并传入完整清单和唯一页块。调用前由宿主完成文件读取，调用期间不得修改字节。新页准入失败时原页保持原状。挂载期间失效则撤下该次展示。不得直接从候选清单推导批准。

切换安装或撤销时，在主线程同步调用 `withdrawTexts()`，即使应用处于后台也要撤下原页。重新创建 Activity 后重新核准并挂载。返回手势或按键须在同一页的同一回调上先收到开始事件。取消复原位移，单独到达的抬起或确认不关窗。确认前再次核对当前安装，已失效则撤下原页。

`mountTexts` 只接静态正文。`mountInput` 只接已核的空字符串初值单行输入和同一状态的正文回显。文本页编辑内容不经过 JNI。

`mountNumberInput` 只接 Android 独立数值页，初值为 `null`。原生编辑器保留原文和选区，仅把已确认的完整原文经 JNI 交给 Rust 同步判值。超过 1024 个 UTF-16 单元时，在复制前拒绝。清空恢复 `null`，零保留为精确值 `0`。小数点后尚未输入数字、格式错误或越界时保留草稿，不更新状态。

两种输入入口都返回只对本次展示有效的主线程停止动作。聚焦、组字中或有草稿时不能直接替换。组字未结束或 UTF-16 尚不完整时等待原编辑器继续输入。输入只更新本次展示的本地状态，不触发业务提交。

## 固定列表只读模型

宿主内部的 `FixedRows.read` 接受完整清单、单个列表页和同步读取当前安装的函数。该函数须核对原窗口、展示和安装代次，失效时返回 `null`。清单上限 16384 字节，页块上限 65536 字节，行数为 1 至 509。Rust 同步核准整页并返回字节位置，宿主保留自己的页副本。按需取原键和正文，允许空正文。原键仅用于精确匹配，禁止归一化或显示为控件标识、文案和辅助名称。

创建、读取、重绑和停止均在同一线程。每个复用位置独占一个 `FixedRows.Slot`。回调须用 `bind` 返回的原行对象调用 `current`，回收时调用 `clear`。换页、撤权或销毁时同步调用旧模型的 `stop` 并清空各位置，重新获得资格须重读整页。`TextActivity` 仍拒绝挂载列表。
