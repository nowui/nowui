# Web 与 App 的声明和交互

两个端各自直接依赖 `@nowui/web` 或 `@nowui/app`。构建时从 [types](types) 复制根声明和局部 JSX 声明。两份包分别声明私有成员，页面、路由和元素只能在本端使用。包内目前仅提供类型，页面渲染和平台交互还需要目标实现。

## 入口与页面

1. 在各自工程的 `src/main.tsx` 默认导出一次 `application({ initialRoute: HomePage.route })`。如有登录页，可另给 `loginRoute`。这两个入口都应能无参进入。
2. 用 `page({ route, setup })` 声明页面。`route` 包含以斜线开头的 `path`。有字符串参数时，在 `params` 内逐个声明参数名和 `"string"`。无参时省略 `params`。仅供嵌入的页面省略整个 `route`。
3. `setup` 接收推导出的只读参数，返回含 `render` 的对象。`navigate` 从目标页面的 `.route` 推导实参。页面声明本身不可当作 JSX 函数组件。

`Page`、`PageSection`、`Row` 和 `Column` 接受本端元素或元素序列。`ScrollView` 和 `Expanded` 各接一个元素。`Divider` 不接子项。`key` 只标识 JSX 实例。滚动方向和剩余空间须在实际布局时核对。

### 等待页面结果

普通 `navigate` 返回 `void`。需要返回选择时，在目标页的 `route` 内声明非空的 `result: { memberId: "string" }`。结果页不能作为启动页或登录页。目标页在自己的确认动作中调用本端 `finishRoute({ memberId })`，字段必须与该页的声明一致。

来源动作必须等待 `const answer = await navigate(ChooseMemberPage.route, { organizationId })`，外层处理器也要等待或返回这次异步动作。只有 `answer.outcome === "confirmed"` 时可读 `answer.value.memberId`。普通退栈为 `cancelled`，打开失败为 `failed`。取消返回预览时继续等待。结果只交给本次发起且实际恢复的原来源一次。

Web 和 App 都能检查结果导航的写法与来源。当前仅 Web 的单参数、单结果两页计划可以生成 macOS 页块。原窗宿主可核对等待、退栈和回写。系统激活与返回手势尚未接入。详见[原窗结果导航](../../crates/client/README.md#在-macos-原窗核对结果导航)。

## 布局与状态

两端与编译器从同一份[表单插槽](field-slots.txt)取得阅读顺序。[Rust 布局计算](../../crates/client/src/layout.rs)按父容器给出的逻辑宽度、最小可读宽度、列间距和上限选择等宽列。单列仍放不下时，宿主需要按允许的模式重新测量。方向在放置时处理，缩放后统一量化绝对边界。

在同步 `setup` 或具名组件中按固定顺序调用 `useState`。普通更新使用当前捕获的值，函数更新读取最新前值。事件直接传入具名函数，绑定参数时使用箭头函数。首次展示依次触发 `onLoad` 和 `onShow`，结束展示时触发 `onHide`，正常销毁时触发 `onDispose`。异步任务在结果交付前还须核对原实例、展示期或记录绑定。

### 受控弹窗

从本端包导入 `Dialog`。在 `setup` 中声明状态，把更新放到事件处理器里。`setup` 和 `render` 求值时不要调用更新函数，包括把更新函数交给立即执行的回调。

```tsx
const [open, setOpen] = useState(false)
const [result, setResult] = useState("未确认")
function confirm() {
  setResult("已确认")
  setOpen(false)
}
function cancel() {
  setOpen(false)
}
return { render: () => <Page>
  <Button onClick={() => setOpen(true)}>打开</Button>
  <Text>{result}</Text>
  <Dialog open={open} title="确认操作" onConfirm={confirm} onCancel={cancel}>
    <Text>继续吗？</Text>
  </Dialog>
</Page> }
```

标题用 `title`，正文放一个本端元素。至少提供一种决定动作。底部按回调生成，正文不要再放执行同一决定的按钮。每次展示只交付一次决定。由页面提交新的 `open` 值控制关闭，取消时保留原结果。

[Web 宿主](../web/dialog.mjs)在原生弹窗实际打开后接收动作。Escape 只交给取消处理器。主动转焦后，关闭时不抢回焦点。触发者换绑时，宿主须更换按钮节点并及时撤销原实例的资格。

Web 和 App 均可将上例编译为页面计划。根页依次放置打开按钮、结果 `Text` 和初始关闭的 `Dialog`。同一 `setup` 中须声明两个处理函数，确认时先写入字符串结果再关闭，取消时只关闭。Web 计划可生成浏览器工程，接管后启用打开按钮，打开失败时可从原按钮重试。也可从这份计划生成 macOS 页块，实际展示和回焦需要宿主支持。微信暂不生成此页。

### 独立数值输入

Web 从 `@nowui/web/number` 具名导入 `InputNumber`，App 从 `@nowui/app/number` 导入。应用直接依赖 `@nowui/core`，所有已选控件和 API 使用同一份 Core。

```tsx
import { page, Page, useState } from "@nowui/web"
import { InputNumber } from "@nowui/web/number"
import type { Decimal } from "@nowui/core"

export const AmountPage = page({
  route: { path: "/amount" },
  setup() {
    const [amount, setAmount] = useState<Decimal | null>(null)
    return {
      render: () => <Page>
        <InputNumber accessibilityLabel="金额" value={amount} onChange={setAmount} />
      </Page>
    }
  }
})
```

清空交付 `null`，零保留为 `Decimal`。输入 `1.` 时保留编辑原文，等待小数部分。控件不能从显示文字推断币种或字段精度。当前只支持独立受控写法，不能把它放进 `FormItem` 代替文本编辑器。

将示例页设为初始页。生成器要求输入框是 `Page` 的唯一子项，名称是静态文字，状态初值为 `null`，`onChange` 直接绑定同一状态的更新函数。

- Web 用 [browser 目标](../compiler/README.md#从客户端入口生成目标产物)生成工程，按原地址 `/amount` 打开。也可声明根路径 `/`。工程包含本次核验的 Core 数值实现。
- App 将示例的两处 `@nowui/web` 换成 `@nowui/app`，保留 `/number` 子路径。用 `android` 目标生成页块，由 [Android 宿主](../../hosts/android/README.md#窗口接入)的 `mountNumberInput` 挂载。宿主须支持 `numberInput`，原生编辑器保留草稿，Rust 判定已确认的原文。微信和其余原生目标尚不支持生成这个控件。

[浏览器编辑器](../web/number.mjs)保留接管前的原文和选区。接管时无法确认选词是否结束，因此只在收到确认输入后更新数值。未完成、格式错误和超限会显示提示，提示暂用简体中文。此时状态中保留的上次合法值不能用作当前输入的提交值。

例如，用户输入 `001.20` 后，页面状态是精确值 `1.2`，输入框仍显示 `001.20`。Next.js 16.2.10 本次生产构建使用内置 React DOM `19.3.0-canary-3f0b9e61-20260317`。在 `dist/compiled/react-dom/cjs/react-dom-client.production.js` 中，`initInput` 在水合时跳过当前值赋写，`updateInput` 在后续渲染时会把不同的受控值写回节点。因此生成页仅给原生文本框设置空初值，避免把规范化后的数字写回草稿。

### 日期与时间选择

Web 从 `@nowui/web/time` 具名导入 `DatePicker` 和 `TimePicker`，App 从 `@nowui/app/time` 导入。使用选择器的应用须直接依赖 `@nowui/core`。选择器、应用和已选用的 API 必须解析到同一份 Core。只用普通控件的页面无需为此引入 Core。

独立使用时，两个选择器都须用 `accessibilityLabel` 提供非空白名称，例如“开始日期”和“开始时间”。日期选择器的 `value` 传 `DateOnly`，时间选择器传 `TimeOnly`，`onChange` 接收对应类型的新值。`generate browser` 支持只含[一个独立选择器](../compiler/README.md#编译独立日期或时间选择器)的 Web 页面。初值和名称使用字符串字面量，`value` 和 `onChange` 直接绑定本页的 `useState` 值和更新函数。`generate macOS` 支持为同一 Web 页面生成原生页块。macOS 内部宿主已接入挂载、草稿编辑和确认。前台显示、系统输入与回焦仍待实测。微信及其他原生目标暂不支持该页面。

[内部宿主](time.mjs)按控件实际编辑的精度接收钟点。例如把 `23:58:59.123457` 的时分改成 `00:01`，结果为 `00:01:59.123457`。只编辑前两位小数为 `.32` 会保留后四位，得到 `.323457`。要清零小数部分，须明确交出六个零。

每次展示都从原字段值建立一份[内部草稿](time.mjs)。日期、钟点、本地日期时间和瞬时各自沿用原类型。取消时丢弃草稿。确认时保留六位微秒，同值不重写，不能把控件显示的毫秒当成原值。

把当地时间换算成瞬时时，宿主须按明确的地区和规则版本给出全部候选。当地时间不存在时请用户重选，重复出现时由用户选定其中一次。缺少规则或偏移不能精确表示时停止换算。

宿主用一次同步读取交出冻结的字段快照和候选。任一项换版都要换对象。只有弹窗的确认处理器可以提交，实际写入点还须同时比对原字段和所选候选。触发者换绑或字段回填后，旧弹窗不能覆盖新值。

### 列表和只读表格

`List` 从 `items` 推导行类型，子函数每次接收一项只读行。Web 还可以从 `@nowui/web` 导入 [Table](../web/table.d.ts)。在页面的 `setup` 里声明行和展示列。

```tsx
const rows = [
  { id: "a", code: "01", name: "甲" },
  { id: "b", code: "02", name: "乙" }
]
return {
  render: () => <Page>
    <Table items={rows} rowKey="id" columns={[
      { colKey: "name", title: "名称" },
      { colKey: "code", title: "编码" }
    ]} />
  </Page>
}
```

`rowKey` 指定行身份字段。`columns` 决定展示顺序，`colKey` 选择行中必有的字符串字段。上例先显示名称，再显示编码。标题可以相同，每个字段只能选一次。

列表和表格共用行键检查。固定数组中直接写出的行键不能是空串或重复值。动态记录由宿主核实键的稳定性与唯一性。换页后缺少某行，不能据此判定该行已删除。

### App 索引列表

从 `@nowui/app` 导入 [IndexList 和 IndexSection](../app/index-list.d.ts)，每个分区直接放一个 `List`。在页面的 `setup` 里分别声明各段的行。

```tsx
const recent = [{ id: "a", name: "甲" }]
const all = [{ id: "a", name: "甲" }, { id: "b", name: "乙" }]
return {
  render: () => <Page>
    <IndexList>
      <IndexSection value="recent" label="最近">
        <List items={recent} rowKey="id">{row => <Text>{row.name}</Text>}</List>
      </IndexSection>
      <IndexSection value="all" label="全部">
        <List items={all} rowKey="id">{row => <Text>{row.name}</Text>}</List>
      </IndexSection>
    </IndexList>
  </Page>
}
```

`value` 是同一索引列表内唯一的固定字符串，`label` 是分区名称，可以重名。上例的两行“甲”分属两个列表，各自在所属列表内按 `id` 识别。

iOS 可生成独占一页的固定索引。各段使用固定名称，空段在 `setup` 中显式声明数组类型，例如 `const recent: readonly Row[] = []`，空段仍显示标题。用 [SceneHost 挂载索引](../../crates/client/README.md#在-ios-场景显示固定索引)。其他 App 目标暂不支持生成这种页面。

### Web 树

从 `@nowui/web` 导入 `Tree`。在 `setup` 中声明根节点，`childrenKey` 指定每个节点存放子数组的字段。整棵树共用一个行键范围，即使两个节点分属不同分支，也要使用不同的键。

```tsx
const folders = [
  { id: "docs", title: "文档", parts: [
    { id: "notes", title: "笔记", parts: [] }
  ] }
]
return {
  render: () => <Page>
    <Tree items={folders} rowKey="id" childrenKey="parts" accessibilityLabel="目录">
      {folder => <Text>{folder.title}</Text>}
    </Tree>
  </Page>
}
```

`accessibilityLabel` 命名整棵树，`folder.title` 是当前项的文字。当前编写检查支持直接声明的固定数组。每一层都要给出子数组。`[]` 表示本次输入明确给出零个子项。分支尚未加载时，不能用空数组推断原记录已删除。

生成的浏览器页面先显示根项。接管后，按 Tab 进入树。上下方向键在可见项间移动。左右方向键随树的当前阅读方向切换。从左到右时，按右方向键展开分支或进入第一个子项，按左方向键收起分支或回到父项。从右到左时，两键作用互换。点击分支文字、按回车或空格都能切换展开状态。展开时只显示本次给出的子项，不发起查询。

### 首次展示时如何接管查询

先由[受信构建宿主](../compiler/README.md#受信宿主如何接入首显查询)核对安装与查询。下面三个模块只供平台宿主接线。页面仍在 `onShow` 的原位置发起查询。

1. 浏览器预取只加载公开内容。真实导航时，只有已确认请求权限、输入固定且提前读取不改变执行顺序，才允许提前执行原查询。无法保证私人数据首次可见时仍获准，就只输出空壳。共享页面和构建块中不得保留查询结果、身份或票据。
2. [浏览器接管](../web/initial-read.mjs)只在同一执行环境中保存原任务。宿主用 `keep` 登记原查询、作用域、授权票、实际请求正文、结果和停止控制器。到原调用处用 `claim` 领取一次。接管后继续等待原结果，失败也不自动重发。旧任务不匹配时，须先确认当前身份有权独立读取，才可重新取数。跨进程时由原进程保管任务并核实交付资格。
3. [展示宿主](show-host.mjs)先遮蔽，再核对原展示期和视图确认。将同一授权修订的撤销信号同时接入查询授权和 `capture` 返回的 `signal`，由 `current` 复核原资格。请求完成后仍须监听撤销。账号、任职或授权换代时，同步遮蔽相关窗口的旧帧并发起清空。页面返回或同一任职重新获准时，按新的展示期和授权重新读取。

登录后的查询由[会话读取宿主](../web/session-reads.mjs)连接首显任务与当前会话。多个窗口共用登录时，装配方须把退出信号同步传到每个相关窗口。先遮蔽并清空仍挂载的旧画面，再结束页面实例。已经卸载的页面由模板清空。远端退出尚未确认时，旧请求即使到达也不能重新显示。另一个独立会话继续使用自己的展示期。

微信单值页换挂载时，先遮蔽旧帧，等正文写入和清空写入逐笔结束。[微信宿主](../app/show-drain.mjs)可用 `withDrain` 按原物理页、原挂载和原票据核实每笔写入是否已排空。`setData` 抛错时，`uncertain` 核实并报告。正常返回后仍在等回调时，换挂载可用 `handoff` 静默核实。每张票只查一次。只有原回调能确认显示，独立排空证明只能释放对应写入，新帧还须单独确认。缺少询证入口或排空证明时保持遮蔽并等待原回调，不能按等待时长推断排空。

## 控件与名称

- `Text` 使用字符串正文。`Button` 有正文时用正文命名，可另给 `icon`。纯图标按钮同时给出图标引用和 `accessibilityLabel`。按钮默认可用且不显示进度，`disabled` 阻断激活，`loading` 只表达进度。平台应在取消、失焦或实例重绑时清除按下态，每次激活只交付一次无参 `onClick`。提交资格由动作单独核对。
- `Icon` 和 `Image` 通过 `source` 引用本端资源。装饰项标记 `decorative`，有独立含义的项提供 `accessibilityLabel`。图像用 `width` 和 `height` 或单独的 `aspectRatio` 确定占位。回退图 `fallback` 沿用同一占位。
- 独立的 `Input` 和 `Switch` 必须提供非空的 `accessibilityLabel`。`Input` 用 `value` 和 `onChange` 传递字符串，`Switch` 用 `checked` 和 `onChange` 传递布尔值。只读文本允许阅读和选择。禁用时阻断操作。父级回填不应触发用户变更。
- 独立的 `RadioGroup` 和 `CheckboxGroup` 必须用非空的 `accessibilityLabel` 命名整组。`options` 中每个选项用 `key` 标识，用 `label` 命名。组名和选项标签不能互相替代。`value` 分别为一个键和只读键数组。`onChange` 收到完整的新值。重复键、无效键和失效的控件绑定均不能交付变更。

## 窗口语言

从本端派生的 `messages` 取键，无参使用 `t(messages.key)`，计数消息使用 `t(messages.key, { count })`。计数须为安全整数。目录及声明见[编译器说明](../compiler/README.md#准备消息与资源声明)。

内部 [windowLanguage](localization.mjs) 为每个窗口独立选表。先匹配请求语言的完整基本标签，再按显式回退顺序匹配相同语言和文字体系，最后取首个回退项。选定后整表使用，缺少必需分支时停止交付。目标端仍需核对实际排版方向、读屏名称和焦点。

## 文本和布尔表单

`Form` 从 `initialValues` 的具名文本和布尔字段推导草稿，唯一子函数接收 `draft`。`FormItem` 通过 `field={draft.fields.text}` 绑定当前表单的字段，并给出 `label`。直接子项只放一个匹配的 `<Input />` 或 `<Switch />`。两者都只用 `FormItem.label` 命名，不能再提供 `accessibilityLabel`。`onSubmit` 只接收合法值的只读快照。

JSX 类型无法判断无参控件的父项。交付前必须由配套编译器检查独立控件、草稿归属、字段类型和重复绑定。仅通过 TypeScript 检查不足以证明这些条件。

宿主把[源编辑器](editor.mjs)绑定到当前展示和[草稿字段](form.mjs)。核权回调可能同步切页、回填或更换编辑器。回调返回后再核原展示、原编辑器和字段修订。文字改回原值也不能恢复旧事件。组字确认与回车提交分开，只有明确没有被输入法消费的回车才能提交。已经派发的命令仍由原宿主结算。

这里借鉴了两处事件处理顺序。Flutter OHOS `a82fc2f1` 的 `packages/flutter/lib/src/services/text_input.dart` 中，`_handleTextInputInvocation` 按当前连接分派输入。在 `packages/flutter/lib/src/widgets/editable_text.dart` 中，`updateEditingValue` 区分选区变化与文字编辑。React 19.2.0 在 [finishEventHandler](https://github.com/facebook/react/blob/v19.2.0/packages/react-dom-bindings/src/events/ReactDOMUpdateBatching.js#L24-L54) 处理完更新后，由 [restoreStateOfTarget](https://github.com/facebook/react/blob/v19.2.0/packages/react-dom-bindings/src/events/ReactDOMControlledComponent.js#L20-L38) 重新取得挂载和当前属性。NowUI 在同一连接内也会换绑，故每次只比较当前字段的修订和对象身份，无须刷新整张表单或向原生控件重写选区。

编写时检查和端包中的类型都不会自动保存草稿。宿主用 [restoreDraft](session-reads.mjs) 按已获准的分区和最后持久确认的修订读取初值。若已有表单，读取前先用 `watch` 记录原实例的字段修订。采用前再核对原任职、授权代次、持久修订和字段修订。期间若换绑或发生编辑，即使文字改回原值也保留当前草稿。

表单只整体采用普通文本和布尔初值，保留空串和 `false`。只读恢复的 `Instant` 保留原类型，当前表单不接收该类型。采用后仍要由用户提交。只有持久层确认写入后才能提示草稿已保存。已发命令的核对与窗口关闭分开处理。

## 核对配色

在 `application` 中用 `theme` 直接给出一个 `#RRGGBB` 品牌色，省略时使用 `#4488ff`。编译工具内置同版 [theme.mjs](theme.mjs)，按算法版本生成亮暗两张表。先在线性 sRGB 中向黑、白各取 64 步候选，逐层量化并去重。优先保留通过全部状态检查的原色，再比较各态的最大通道偏移。

普通文字的对比度至少为 4.5∶1，大字和必要边界至少为 3∶1。判断使用最终量化颜色的实际比值。焦点环与按钮之间需留出承载面同色间隔。背景未知或没有同时满足各状态的组合时停止生成。系统覆盖颜色或改变相邻面时，须按目标实际显示重新核对。
