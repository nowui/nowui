# Windows 静态正文宿主

在 Windows 上用 .NET 10 构建本目录的 WinUI 3 类库。

```sh
dotnet restore --locked-mode
dotnet build --no-restore
```

在仓库根目录为应用的架构构建 Rust 动态库。x64 使用下方命令，Arm64 将目标换为 `aarch64-pc-windows-msvc`。把对应的 `nowui_client.dll` 放入应用的本机库目录。

```sh
cargo rustc --locked -p nowui-client --lib --target x86_64-pc-windows-msvc --crate-type cdylib
```

每个窗口在自己的 UI 线程上创建一个 `WindowHost`，传入已加载的空 `ContentControl`。容器只承载静态正文，编辑区由应用保留。安装回调同步返回独立批准的 `TextInstallation`，失效返回 `null`。安装代次不可复用，禁止从候选清单自定批准。

调用 `MountTexts` 时传入完整清单和唯一页块，直到返回都要保持原字节不变。撤权或切换安装时同步调用 `WithdrawTexts`。收到 `GeometryChanged` 后重新读取 `Geometry()`，使用当前窗口的逻辑尺寸、缩放和可见性。正文控件用页块引用作为自动化标识。

每次编辑调用 `Changed()` 并保留返回值。保存成功后把对应的编辑票据传给 `Saved`。窗口有未保存编辑时，宿主取消当前关闭请求，应用在同一窗口展示确认面板。面板结束后回到该窗口的 `Dispatcher`，用原请求调用 `ResolveClose`。只有明确放弃编辑才传 `true`，取消或失败均传 `false`。同步发起确认抛出的异常可从 `CloseError` 读取。关闭窗口会自动解绑，提前移除宿主时在所属线程调用 `Dispose()`。
