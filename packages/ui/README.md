# Web 与 App 的声明和主题

两个端各自直接依赖 `@nowui/web` 或 `@nowui/app`。构建时从 [types](types) 复制根声明和局部 JSX 声明。两份包分别声明私有成员，页面、路由和元素只能在本端使用。包内目前仅提供类型，页面渲染和平台交互还需要目标实现。

## 入口与页面

1. 在各自工程的 `src/main.tsx` 默认导出一次 `application({ initialRoute: HomePage.route })`。如有登录页，可另给 `loginRoute`。这两个入口都应能无参进入。
2. 用 `page({ route, setup })` 声明页面。`route` 包含以斜线开头的 `path`。有字符串参数时，在 `params` 内逐个声明参数名和 `"string"`。无参时省略 `params`。仅供嵌入的页面省略整个 `route`。
3. `setup` 接收推导出的只读参数，返回含 `render` 的对象。`navigate` 从目标页面的 `.route` 推导实参。页面声明本身不可当作 JSX 函数组件。

`Page`、`PageSection`、`Row` 和 `Column` 接受本端元素或元素序列。`ScrollView` 和 `Expanded` 各接一个元素。`Divider` 不接子项。`key` 只标识 JSX 实例。滚动方向和剩余空间须在实际布局时核对。

## 控件与名称

- `Text` 使用字符串正文。`Button` 有正文时用正文命名，可另给 `icon`。纯图标按钮同时给出图标引用和 `accessibilityLabel`。按钮默认可用且不显示进度，`disabled` 阻断激活，`loading` 只表达进度。平台应在取消、失焦或实例重绑时清除按下态，每次激活只交付一次无参 `onClick`。提交资格由动作单独核对。
- `Icon` 和 `Image` 通过 `source` 引用本端资源。装饰项标记 `decorative`，有独立含义的项提供 `accessibilityLabel`。图像用 `width` 和 `height` 或单独的 `aspectRatio` 确定占位。回退图 `fallback` 沿用同一占位。
- 独立 `Input` 用 `value` 和 `onChange` 传递字符串，`Switch` 用 `checked` 和 `onChange` 传递布尔值。只读文本允许阅读和选择。禁用时阻断操作。父级回填不应触发用户变更。

## 窗口语言

从本端派生的 `messages` 取键，无参使用 `t(messages.key)`，计数消息使用 `t(messages.key, { count })`。计数须为安全整数。目录及声明见[编译器说明](../compiler/README.md#准备消息与资源声明)。

内部 [windowLanguage](localization.mjs) 为每个窗口独立选表。先匹配请求语言的完整基本标签，再按显式回退顺序匹配相同语言和文字体系，最后取首个回退项。选定后整表使用，缺少必需分支时停止交付。目标端仍需核对实际排版方向、读屏名称和焦点。

## 文本和布尔表单

独立的 `Input` 同时接收 `value` 和 `onChange`，独立的 `Switch` 同时接收 `checked` 和 `onChange`。`Form` 从 `initialValues` 的具名文本和布尔字段推导草稿，唯一子函数接收 `draft`。`FormItem` 通过 `field={draft.fields.text}` 绑定当前表单的字段，并给出 `label`。直接子项只放一个匹配的 `<Input />` 或 `<Switch />`。`onSubmit` 只接收合法值的只读快照。

JSX 类型无法判断无参控件的父项。交付前必须由配套编译器检查独立控件、草稿归属、字段类型和重复绑定。仅通过 TypeScript 检查不足以证明这些条件。

## 核对配色

在 `application` 中用 `theme` 直接给出一个 `#RRGGBB` 品牌色，省略时使用 `#4488ff`。编译工具内置同版 [theme.mjs](theme.mjs)，按算法版本生成亮暗两张表。先在线性 sRGB 中向黑、白各取 64 步候选，逐层量化并去重。优先保留通过全部状态检查的原色，再比较各态的最大通道偏移。

普通文字的对比度至少为 4.5∶1，大字和必要边界至少为 3∶1。判断使用最终量化颜色的实际比值。焦点环与按钮之间需留出承载面同色间隔。背景未知或没有同时满足各状态的组合时停止生成。系统覆盖颜色或改变相邻面时，须按目标实际显示重新核对。
