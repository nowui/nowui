# 查源码、API 和执行记录

在仓库根目录按项目说明构建，安装包后的可执行入口为 `nowui`。以下命令直接使用构建产物。所有正常输出都是 JSON。只传入已获准读取的本地证据。Graph 不启动编译或执行请求。

## 检查 API

先在框架根目录构建同版[编译器](../compiler/README.md)和 Graph。为待检查工程安装同版 SDK，将 `config` 设为工程的 `tsconfig.json` 路径，`entry` 设为源码入口。入口和源码位置均相对配置目录。

```sh
pnpm install --frozen-lockfile
pnpm --filter @nowui/compiler run build
pnpm --filter @nowui/graph run build
cargo build --locked -p nowui-compiler
export PATH="$PWD/target/debug:$PATH"
node packages/graph/dist/cli.js lint --api --tsconfig "$config" --entry "$entry"
nowui-compiler "$config" "$entry" > plan.json
```

API Lint 调用正式编译器的 `--diagnostics=json`，在标准输出交付一份 JSON。成功时给出 revision 和 buildId。失败时 `complete` 为 false，不交付构建标识。每项诊断保留 code、severity、message、suggestion、span 和已有的 related。无法定位时 span 为 null。若 truncated 为 true，omitted 说明还有多少条未交付。修复后重查，不能用本轮结果撤下未检查部分的错误。

退出码 0 表示检查通过，1 表示源码错误（source），2 表示配置（configuration）或工具（tool）问题。若工具未启动、超时或未返回有效报告，Lint 给出 error，保留空诊断数组。不能把空数组当作检查通过。

检查工作区源码用 `lint --tsconfig "$config" --entry "$entry" --revision "$revision"`，版本由工作区提供。加 `--edits edits.json` 可检查未保存的修改。文件是编译器的编辑数组，每项提供相对配置目录的 file 及全文 text，删除用 null。诊断中的 span 对应本轮草稿。草稿不写回，也不产生正式构建标识。

草稿涉及上级目录时，Lint 先加载磁盘上的入口，确认本次应用实际引用的工作区源码，再在同一会话中检查草稿。跨包编辑只能覆盖已加载的源码。混入未选用的模块或依赖安装目录中的文件时，整批编辑会被拒绝。

框架单元测试无需数据库。

```sh
pnpm --filter @nowui/graph run test
```

### 独立安装 Compiler 与 Graph

下面沿用[编译器的独立工具目录](../compiler/README.md#安装到独立工具目录)。两个包都从本地安装。工具目录自己的 pnpm 配置让 Graph 也使用这份编译器包。保留 `bin`、`node_modules` 和内部链接，同平台换目录后更新 PATH。

```sh
tool="$(mktemp -d)"
mkdir "$tool/bin"
cp target/debug/nowui-compiler "$tool/bin/"
pnpm --filter @nowui/compiler pack --pack-destination "$tool"
pnpm --filter @nowui/graph pack --pack-destination "$tool"
(
  cd "$tool"
  printf '%s\n' '{"private":true,"dependencies":{"@nowui/compiler":"file:./nowui-compiler-0.0.1.tgz","@nowui/graph":"file:./nowui-graph-0.0.1.tgz"}}' > package.json
  printf '%s\n' 'overrides:' '  "@nowui/compiler": "file:./nowui-compiler-0.0.1.tgz"' > pnpm-workspace.yaml
  pnpm install --ignore-scripts
)
export PATH="$tool/bin:$tool/node_modules/.bin:$PATH"
nowui lint --api --tsconfig "$config" --entry "$entry"
```

## 定位双端页面

本地 `nowui graph` 只查询显式提供的原件。请在选择文件时核对版本、端和读取权限。命令会拒绝 `snapshot`、`targets` 和其他未支持字段，退出码为 2。需要按快照或目标限制范围时，先由受信宿主完成核对，不能删掉限制后沿用原结论。

用同版 [Compiler](../compiler/README.md#准备消息与资源声明) 的 `analyze` 取得 `facts`，再用 `new SourceGraph(facts)` 建立索引。调用 `graph.query({ revision, roots: [{ span }] })`，位置取自该修订的 `facts.client`。换稿后用 `graph.update(previousRevision, facts)` 更新，旧位置不能跨修订使用。

| 查询位置 | 可以核对 |
| --- | --- |
| 入口、路由引用或页面声明 | 本端入口、实际引用和页面声明 |
| 页面回调或导航参数 | 页面定义、生命周期声明和每次导航的目标与实参 |
| 表单字段或直接编辑器 | 当前表单、初值位置和实际绑定 |
| 表单的提交按钮、直接正文或生效的 `type` 值 | `clientForm` 给出所属表单。沿 `form.submitSpan` 查原 `onSubmit`，沿 `form.submitter` 查同一草稿下的 `Column`、按钮和类型位置。普通点击单独定位，提交是否发生须另核 |
| 行键或集合来源 | 列表、Web 树或表格的行键字段声明，以及列表和树的行函数。常量转交逐跳核对引用 |
| App 索引列表、分区、段值或名称 | `clientIndexSection` 给出所属索引及直属列表的位置。查 `section.listSpan` 可反查分区和本段的 `clientList`。同名段各自定位，集合改绑时撤下对应关联 |
| Web 树的组件、节点或子数组 | `clientTree` 给出原集合及行键、分支字段和回调位置。查组件整段可按前序取得 `clientTreeNode`，查子数组可找到所属节点及直接子项。子项的 `parentKeySpan` 指向直接父项的键值原位。显式空数组仅说明本次声明为空，不能推断删除或实际加载情况 |
| 表格的列字段、标题或原字段声明 | `clientTableColumn` 给出该表的行键与本列声明。查 `columnsSpan` 可按展示顺序逐页取得各列 |
| 状态初值、绑定或引用 | 状态调用及声明它的页面或组件 |
| 请求、操作、输入或触发处 | 同次消费调用、可定位的事件和生命周期路径 |
| Core 的直接 `parse` 调用、接收者、方法或具名导入与转出 | `clientCoreParse` 给出本端已核的 Core 摘要、实际类型和各跳原名与别名的位置 |
| SDK 导入、组件声明或标签 | 组件使用点、声明来源、实例键、展开和覆盖位置 |
| 品牌色字面量或省略品牌色的入口 | 主题来源、算法、色表摘要及静态依赖。双端可反查 SDK 的 `Page`、`Text`、`Button`、单色 `Icon` 和独立 `Input`，Web 还包括独立 `InputNumber`、`DatePicker`、`TimePicker`、`Switch`、`RadioGroup`、`CheckboxGroup`，以及经草稿和字段引用核实的表单主编辑器 `Input` 与 `Switch`。窗口实际采用的颜色和系统覆盖须另核 |
| 消息声明、译项、复数分支或调用 | 所选目录摘要、语言、声明和调用参数位置 |
| 资源清单键、派生成员或组件属性 | 选用资源、文件摘要和具体引用位置 |

同一 Core 导入可关联多处调用。没有定位到调用不能证明没有使用，也不能判断常量折叠或目标生成。

编译器给出 `setupReference` 时，可从具名 `setup` 的使用处或声明查对应的 `clientPage`。多页共用同一钩子时，从钩子查各页，从 `clientRequest` 查该钩子的调用路径。同修订更正只撤下失去绑定的页面关联。最后一页撤下时，钩子的请求路径也随之撤下，仍可独立查直接调用和事件源码。

共享组件导入只列使用点，跟随标签查具体属性。`clientCall` 定位直接调用，`clientRequest` 保留能追到的触发点与中间调用。编译器提供 `via[].calleeReferences` 或 `via[].argumentReferences` 时，可分别从被调函数或回调实参经过的常量引用反查请求。同修订更正时，任一处改绑、缺失或有歧义就撤下依赖它的路径。读取受控投影仍须独立核对用途和授权。编译期位置无法证明加载、交互、回退或显示已经发生。

直接批量更新可从 `clientCall.call.assignments` 查看能确定的原项下标、输入路径、项使用处、属性名和右值表达式位置。下标从零开始，缺项不补号。同一对象用两次会保留两处使用。从这些位置反查时，`clientAssignment` 只给命中的赋值和原调用位置。引用更正后无法确认原文件绑定时，撤下该文件的赋值关联，保留可独立核实的调用。

普通候选的 `candidate.consumer.calls` 在消费检查和实装文件核对通过后，按本次批准的更新路径和批量上限核对赋值。页面入口须有同修订、同端、同工程的客户端事实。独立 TypeScript 入口须有编译器同次提供的完整源码覆盖，保留直接赋值位置，不推断页面或触发点。缺少赋值证据时仍可查已确认的调用，不能推断字段被省略。位置不包含实际输入值，也不能证明请求发出或执行成功。

结果导航可从 `await` 整段查 `clientNavigation`，从 `finishRoute` 的调用和字段查 `clientFinish`。从结果读取处沿普通引用到声明键，再查同名且位置唯一的键，可见目标页、各处等待与本页返回调用。转义标识符按实际原标记核对。缺少唯一声明时，仍可按 `route.result` 的整项位置查询。实参和返回字段各按自己的声明核对。

macOS 结果导航须按同一清单的 `navigate` 和 `routeResult` 能力同时核对两页。首页第 8、9 个引用指等待和导航，第 12 个从受检计划定位完整确认条件，第 13、14 个指结果读取和状态更新。目标页第 18、19 个分别指入参整项和结果声明键，即使同名也分开。第 21 个读取入参作为按钮文字，第 23 至 25 个指 `finishRoute` 调用、返回字段和原值。空串可以是返回值。引用不能证明实际确认或取消，页块和窗口记录由宿主独立核验。

目标页显式解构入参时，按 `parameterBindings` 分别核对原键到入参声明、正文到局部声明的引用，即使两处同名也各自核对。简写和缺少这项记录的旧事实只能核对局部读取。对象读取须同时核对参数对象和字段声明。

编译器提供 `references` 时，Graph 逐处核对被调别名和对象转交的原引用。撤回、改绑或歧义会撤下受影响的调用，恢复原引用后可重查。旧事实没有记录的转交不能据此核实。同一路由的多个调用按源码位置区分，实际打开次数、返回给哪次调用及是否采纳需要宿主记录。

具名导航按钮的生成位置沿生效的 `disabled`、`loading` 原值反查。浏览器分别记录禁用保护、渲染及忙碌提示。微信分别记录数据初值、模板绑定及禁用保护。省略的默认值没有原位，被覆盖的前项仍可从组件属性查到。实际打开次数与是否展示需另查宿主记录。

浏览器[固定表格](../compiler/README.md)的生成映射用 `table` 定位组件标签，`column` 和 `title` 定位原列字段名与标题。按 `row` 找到原项，`cell` 和 `text` 分别指向这一项的字段名和字符串值。即使标题或正文相同，也按本次列序和逐行原位置区分。显式行类型的声明只记一次，生成位置仍指向每行的实际赋值。行键仅在明确选为展示列时才有对应单元格。

macOS、Windows 和 Linux 的固定表格须同时声明 `content`、`table` 和 `text`。宿主报告缺少表格能力时，第 3 个引用回到 `Table` 标签。每个 `tableColumn` 指向原 `colKey`，可查同列的标题位置。每个 `tableRow` 指向原行，可查行键位置。其后的 `tableCell` 按列序指向原值，可查该行的字段名和对应列。页块由宿主独立核验，这些位置不能证明实际展示、排序或翻页。

浏览器固定树用 `tree` 和 `label` 定位原组件标签与辅助名称。`node` 指向本项的原键，`parent` 指向直接父项的原键。查询同一个键可得到自身和所有直接子项对它的引用。生成编号仅在本件内核对父子关系。`text` 指向本项正文的字面量，`readSpan` 关联同一行回调里的读取表达式。按该表达式能查出所有展开的正文位置，无法据此判断模板实际读取次数或节点是否已展示。

macOS、Windows 和 Linux 的固定树须同时声明 `content`、`tree` 和 `text`。第 3 个引用指向 `Tree` 标签，可查整树名称的 `labelSpan`。第 4 个起，每个 `treeNode` 按前序指向本项原键，`nodeSpan` 指向整项，`childrenSpan` 指向子数组，`textSpan` 指向本项正文，`readSpan` 指向共用的读取表达式。只有子项才有直接父键的 `parentKeySpan`。这些位置覆盖整棵树，无法判断节点是否已展开或可见。

浏览器独立 `InputNumber` 页在 `app/Editor.jsx` 定位状态、初值、辅助名称、读取、更新函数引用和输入标签。读取和 `onChange` 必须分别指向同一次解构的值与更新函数。映射只证明生成来源，无法据此判断实际编辑、金额字段、请求或提交。

浏览器独立 `DatePicker` 和 `TimePicker` 页在 `app/Editor.jsx` 分别定位名称、解析原串、规范初值、状态、读取、更新函数引用和触发按钮。即使名称与原串同文，`accessibilityLabel` 和 `literal` 也各指原位。`initial` 从同版计划的规范串回到状态初值表达式，守卫和初值须引用同一次 Core 解析的结果。仅凭编写事实无法确认规范值，生成位置也不能证明弹窗已打开或用户已确认。

浏览器独立 `Switch` 页的 `read` 和 `event` 分别回到 `checked` 右值和同一状态的更新函数引用。简写 `disabled` 指向整个属性，显式布尔值指向原值，省略时没有该位置。接管前的临时禁用不计入原声明。生成文件里同文标识符的具体用途由生成端核实，查询须使用同次核准的映射摘要。

浏览器受控 `Dialog` 在 `app/Editor.jsx` 中保留展示与结果两组状态。打开按钮的处理器定义和使用都回到原 `onClick` 表达式。确认与取消分别指向具名函数的声明和各自的属性右值。两处关闭虽写同一状态，仍按所在函数区分。结果初值、按钮文字、标题、正文和确认结果即使同文也各有原位。实际进场、决定交付和回焦须另查宿主记录。

浏览器单字段表单可从 `app/Editor.jsx` 的 `label` 和 `input` 回到原 `FormItem` 与直接编辑器。`fieldName` 指初值对象的字段名，`argument` 指提交参数所读的成员名。它与草稿成员必须指向同一声明。`fieldInitial` 是草稿初值，`initial` 是回显状态初值，二者同文仍分开定位。`update` 和 `read` 分别核对同一状态的更新函数与正文读取。实际确认、提交和显示须另查运行证据。

显式提交按钮另有四处位置。`column` 和 `button` 回到同一表单的 `Column` 和 `Button` 标签，`submitType` 指生效的 `type` 原值，`text` 指按钮正文。用按钮标签查 `clientForm` 可继续定位原 `onSubmit`。只有直属字段的表单仍保留原 13 处位置，隐藏按钮没有独立来源。

浏览器单开关表单须有显式提交按钮。`input` 指向该字段的 `Switch`，`fieldInitial` 指布尔初值。`whenTrue` 和 `whenFalse` 分别回到提交函数中两支字符串的原位，同文和空串也分开。仅凭这些位置无法判断用户是否切换或实际显示了哪一支。

macOS 文本表单的原生定位须核对本次清单、映射和源码。清单要求 `textForm` 而宿主缺少该能力时，第 5 个引用回到 `Form` 标签。第 4、7 个引用分别指回显和草稿初值，第 8 个指 `onSubmit`。直属字段共 17 处，显式提交共 21 处，后者另核 `column` 与 `button` 能力。页块由宿主独立核验，拒绝位置不能证明实际编辑或提交。

macOS 单开关表单共 23 处，清单须声明 `switchForm`、`switchInput`、`content`、`state`、`text`、`column` 和 `button`。宿主缺少 `switchForm` 时，第 5 个引用回到 `Form`。第 7 个指布尔草稿初值，第 8 个仍指表单的 `onSubmit`。第 13、14 个分别指真、假两支正文，第 19 个指字段的 `Switch` 标签。同文的两支也各占一处，实际采用哪支须另查提交记录。

Android 独立数值页按原生引用依次定位页面、内容、状态、空初值、数值控件、读取、辅助名称和更新函数。宿主先独立核验页块与清单。即使两个构建的页块字节相同，也要沿本次构建的映射回查。缺少拒绝引用时，具体位置保持未知。

macOS 受控 `Dialog` 要求清单声明 `content`、`state`、`button`、`text` 和 `dialog`，共 24 处引用。第 9、17、22 个分别指打开、确认和取消处理器的使用位置。第 13 个指弹窗标签。确认先写结果再关闭，取消只关闭。第 20、23 个指两次关闭写入，第 21、24 个指各自写入的 `false`。五份文字可共用页内字节，须按原引用查来源。通道收发记录不能证明决定已执行。

macOS 独立日期和时间选择器要求清单声明 `content`、`state` 与 `pickerInput`。第 4 个引用指向状态初值表达式，`literalSpan` 另指同一次 Core 解析的原串。第 5 至 8 个引用依次指向控件标签、状态读取、辅助名称和更新函数。规范初值与名称即使同文也分开定位、分别计费。拒绝位置不能证明宿主已启用控件或用户已确认。

原生独立开关的第 3 至 8 个引用依次对应状态、布尔初值、`Switch` 标签、读取、辅助名称和更新函数。声明了 `disabled` 才有第 9 个引用，显式 `false` 也需要禁用能力。定位只核对同次拒绝的来源，不代表宿主已经启用控件。

独立 `RadioGroup` 和 `CheckboxGroup` 的浏览器映射分别用 `optionKey` 和 `optionLabel` 定位候选的键与标签。原生页块第 4 个引用指向完整初值，第 5 个指向组件标签。更新函数和可选的禁用声明之后，每个 `choiceOption` 按原数组顺序指向一项，同时给出 `keySpan` 和 `labelSpan`。只有键在初值中出现时才给出对应的 `initialSpan`。同文候选各自保留原位，初值无法证明用户后续的选择。

### 批量核对首显位置

受信宿主调用 `api.bindShowQuery(graph, files, current)`，绑定同一读者、`showGenerated` 用途及本次安装和构建。宿主用 `scope` 把每个引用对象映射到原始位置和独立撤销信号。源码位置用 `span` 表示，生成文件用 `path` 和字节偏移 `offset` 表示。工具只向返回的读取函数传入 `{ roots }`，每次 1 到 32 个引用。

按输入顺序读取 `results`，重复引用保留原位置。每批共用一次映射核对。匹配返回 `matched` 和位置，查过但未匹配返回 `empty`，证据不足返回 `gap`。未知引用与已撤权引用均返回 `denied`。整份绑定失效时返回 `undefined`，重新获准须重新绑定。用这些位置可以反查本次生成依据，实际显示仍须单独取证。

Node.js 24.22.0 的 `internal/util/comparisons` 中，`objEquiv` 会读取属性值。因此比较前先核静态字段，避免取值时切换读者。核权回调也可能同步触发另一次读取。内层一旦确认绑定失效，外层不得再交付旧位置或操作。

## 从应用选用查到操作集合

每份计划单独建立索引。将下面的占位值替换为该计划的版本、构建标识和包的永久身份。

```sh
node packages/graph/dist/cli.js graph --plan plan.json \
  --query '{"revision":"输入版本","buildId":"构建标识","roots":[{"moduleId":"模块身份"}]}'
```

响应的 `assembly` 标明工程、应用入口、SDK 版本和公开类型摘要。用工程或模块的 `moduleId` 查包清单、逐次导入与重导出、集合和成员。导入只证明文件依赖。用 `application.span` 查应用及其可见集合，再用集合的 `span` 查成员。已选集合的 `selectedAt` 指向 `application({ operations: [...] })` 中的引用。用操作身份反查时，`membership` 保留模块、集合、成员引用和声明位置。未选用时返回声明和 `not-selected`，不提供可执行操作。选用本身不授予权限。

换版时从新计划建立新索引，同时更新请求中的 revision 和 buildId。重新查永久身份，不能按同名包、路径或旧位置沿用结论。缺少旧版证据时无法判断是否改名。

## 追溯访问要求和认证意图

普通操作的 `origin.access` 指向根声明中的访问例外。缺省仍要求登录和操作授权。根操作发起转调时，沿调用链查实际执行来源，访问例外仍由根声明决定。

认证操作按 `origin.intent` 区分登录和发码。可从原列、请求属性、形参、实参或 SDK 调用位置反查。申请标识在发码响应中是输出，在短信登录中是输入。两处使用同一声明不能证明发生过一次认证。

对受保护计划，普通执行和保护入口只返回静态来源。`sensitive-static-only` 表示缺少相应用途的独立证据。受信宿主可通过 `bindPasswordAttempt` 核对一次口令尝试，通过 `bindStoreObservation` 核对受控存储的读取、锁定和更新。存储观察只返回用途序号、阶段、匿名计数与成本。回滚中缺失的行数和命中数保持未知。身份核实、当前权限和脱敏结果要分别取证。

`bindSmsAttempt` 通过 `purpose` 区分申请、确认和只读复核。待发记录不能证明短信已送达。受理后被拒绝或回滚的尝试仍可能待裁决。持久终态由宿主独立确认，不能据此推断设备已接管。

`bindSmsDelivery` 仅关联发码根。用独立资格分别核 `dispatch` 的交接、`receipt` 的当次回执和 `inspect` 的持久状态。每个绑定只能查同一投递。迟到的接收回执不能覆盖终态。未确认可能发生在交接前或交接后，缺少原证据时保留未知。原事件号、目标、正文和摘要均留在受信宿主。

`bindLoginSession` 只接受已选认证集合中的口令登录或短信登录。按 `adopt`、`validate`、`renew`、`logout` 区分接管、核验、续期和退出。原登录裁决、会话事务、服务交付与设备生效分别核实。提交后拒交仍保留提交事实。缺少端侧确认时，设备结果保持未知。

核对事务后，读取设备证明前会再查当前资格。对同一次绑定，先前的证据只用来识别矛盾，不补后一次缺失的阶段。确认回滚的短信申请不能获得派发资格，已拒绝的口令尝试不能产生有效会话。退出已提交与同一次退出被拒绝也不能并存。

`bindPasswordBatch` 分开统计口令创建、验证和升级。计算次数不代表实际写入次数。驱动调用按宿主观察的顺序记录，缺少的采样保持未知。

观察内容轮换时，另用 `purpose: "contentRotation"` 绑定存储观察。按受保护字段统计库存，显式空值也有封装。查找代次和唯一保护必须持续不变。库存清零后，只有独立核实撤销批准和旧代停用，才记录本次装配已撤旧。

用 `purpose: "lookupRotation"` 观察查找依据的轮换。按相邻快照核对同一键集的双写、分批补齐、切换与退回。本机停用旧代不能证明材料已销毁或其他进程都已切换。

## 追溯跨包 Service

从公开函数的 `{"serviceId":"函数永久身份"}` 查已选操作中的每次调用。也可用声明、调用、实参、形参或最终执行点的源码位置查询。私有函数按位置查，不按名称合并。

`serviceCall` 位置记录保留根操作、调用方包、从零开始的调用顺序和目标函数。从根操作查 `serviceCalls` 可顺序核实每次传参。键集读取与集合更新都原样传递输入。调用、实参和形参位置能反查实际读取或更新的提供方字段。

权限、事务和执行记录按根操作核对，导出函数不会单独成为 HTTP 入口。调用链来自编译计划，不能证明某次请求实际经过每一处源码。

集合更新用根操作的追踪号和 `inputPath: [i]` 查原项。静态 `uses[].permission` 说明主键与旧版本需要 filter，用于赋值的字段需要 write。实际写入列看该项所在语句的 `paths`。缺省列不参与赋值。行范围、实际缺少哪项权限及冲突原因仍须独立证据。

逐项校验拒绝且尚未执行时，`execution.invalidInputIndex` 取本次提交数组中从零开始的下标，`invalidInputPath` 按同版声明还原。普通更新和 Service 更新在数据库准入后校验，受控更新在准入前校验。缺少下标时不从查询位置、项数或零 SQL 推断错项。定位到原项也不能确定出错字段或界面重排后的位置。

`batch.recovery` 为 `null` 表示普通集合更新，`receipt` 表示声明了回执要求。按 `batch.recoverySpan` 或 `creation.recoverySpan` 查找原字面量，也可用该处源码位置反查 `role` 为 `recovery` 的根操作。计划中缺少必要声明或错用执行点时拒绝核对。按根事务的 `outcome` 核对实际结果。声明不能证明已收到回执或具备恢复能力，提交未知时不得重发。

直接分页可由受信宿主通过 `bindPageObservation` 核对同次轨迹、输入存在性、准入与交付。独立批准的访问模式要与根声明一致。关联分页由 `bindRelatedPageObservation` 沿实际外键核对两端用途，并区分等待期间的配对变化与最终交付。缺少同次授权范围证据时保留未知，不能用两端各自的授权总数推断哪些行允许配对。

## 从消费工程反查客户端候选

构建侧使用同版正式计划、独立的批准清单和实际交付给生成器的候选。保留编译器输出的原始紧凑 JSON。先用 Lint 调用 [正式候选命令](../compiler/README.md#生成获准范围内的客户端候选) 重新投影并比对，成功后再交付核对文件。禁止从待核计划中自动批准操作。

```sh
node packages/graph/dist/cli.js lint --plan plan.json --scope scope.json \
  --candidate candidate.json > checked.json
```

查询时显式指定消费工程、目标、候选和根操作。沿用同一份计划的 revision 与 buildId。离线候选允许逐项核对。宿主还须[核实集合完整性与当前批准](../compiler/README.md#宿主如何核对一份批准)。

要反查实装文件，在查询中同时提供 `--facts` 指定的消费工程编译事实和 `--generated` 指定的受信生成目录。先核对声明和公开映射。再查看 `candidate.consumer.artifacts` 中的 `kind`。

- `matched` 表示入口、示例文档、包清单、公开合同、授权处理和所需编解码文件均与本次安装记录相符。清单忽略格式空白，保留键序。
- `gap` 表示材料缺失或不一致，具体原因见 `reason`。已定位的直接调用仍可用于排查。文件相符也不能证明真实调用、宿主授权或响应送达。

核对表单或 AI 使用的 `api-contract.json` 时，Graph 根据同版候选逐项检查公开操作、输入限制、输出和错误归属，再比对文件原始字节摘要。即使生成目录与安装目录内容相同，违反候选合同也会返回 `contract-mismatch`。取得说明前还要由宿主核实该安装和本次用途的授权。

宿主用 `ApiGraph.bindVisibleOperation(name, purpose, authorize)` 绑定一次读取用途。工具只持有读取函数。

- `suggestion`、`form`、`ai` 分别用于补全、表单和 AI，每次返回一个操作的公开合同。
- `example` 独立核准。Graph 逐段核对已装 README 的完整模板、顺序和调用参数，只返回对应操作的代码。多余文字或错误示例会阻止示例交付。

缺少安装依据或授权时返回 `undefined`。读取前后都要检查本次资格。文件改变或批准撤销时，宿主须立即停用原安装代次，丢弃旧索引和缓存内容。重新获准后重新绑定。读取函数失效不会删除已装文件。

```sh
node packages/graph/dist/cli.js graph --plan plan.json --candidate-check checked.json \
  --query '{"revision":"输入版本","buildId":"构建标识","candidate":{"consumerProjectId":"消费工程身份","target":"web","candidateId":"候选标识"},"roots":[{"operationId":"根查询身份"}]}'
```

- `candidate.contract` 按根操作保留种类、输入、输出和有序错误清单。查询省略 `recovery`，沿用七项通用错误。分组游标查询和要求命中的主键查询分别追加本操作声明的错误。普通命令明确给出 `recovery: null`，在七项之后追加 `CONFLICT` 和 `COMMIT_UNKNOWN`。
- 主键单行查询的返回类型和错误码须一起核对。`bounded.resultNullable` 为真时，候选返回 `nullableObject`。要求命中时，候选返回 `object`，额外错误来自 `bounded.onMissing.code`。只有执行记录能证明某次请求触发了该错误。
- 分页上下限、缺省值、偏移限制和 `total` 的约束取自正式合同。筛选字段按原条件顺序核对能否省略、能否为空和实际长度上限。直接比较本行外键时，目标主键只用于核对字段来源。实际采用了哪些条件可查执行记录的 `conditionIndexes`。
- 输出别名沿 `candidate.output[].source` 查同版投影和原字段。整数和布尔值的类型、可空性必须一致。整数投影保留有效下限，只有上限低于安全整数上界时才带 `max`。漏掉限制或夹带创建默认值都会阻断关联。
- 枚举按来源模型和字段身份核对全部键。候选用 UTF-8 字节序排列，保留大小写和 Unicode 原文。只改声明顺序时公开值域不变，新构建仍须重新核准。增删键后不能沿用旧候选，旧数据、任务和消费者的影响须另查。
- 普通 `int64` 投影用十进制字符串 `"-9223372036854775808"` 标明下界。可空字段仍须存在，版本从 1 起，分页总数从 0 起。候选不包含模型原名或行值。
- `dateOnly`、`timeOnly` 和 `localDateTime` 输出只保留名称、原类型和可空性。改用同类型的另一列时，公开字段可以完全相同，须按新构建核准，再从投影查原字段身份。候选核对不证明客户端已正确解码微秒或校验日期。
- 直接投影外键时，公开字段为 `uuid`。构建侧沿原列的 `targetKey` 查同模块目标主键。读取用途只落在原行，不能据此认定访问了目标表或获得了该表的权限。直接投影的 `instant` 保留可空性，非空值使用 UTC 六位微秒原文，客户端对应 `@nowui/core` 的 `Instant`。
- 小数保留原列的 `precision` 和 `scale`。金额的 `currency` 只给出本行币种的公开别名。多个金额可以共享同一币种，构建侧沿各自的 `currencyPaths` 核对原字段身份和唯一投影。普通小数省略 `currency`。
- 系统时间只有显式读取时才能作为 `instant` 输出。可从投影的 `reference` 回到读取原行，按模型派生身份区分创建时间和更新时间。写入时的自动维护不授予读取权限。
- 候选检查透传正式编译器的结构化诊断。源码问题按 `span` 回查，配置错误没有原行时保留 `null`。实际文件与重新生成的候选不一致时报告 `mismatch`。
- 含条件唯一的模型仅在直接读单表、按真实主键升序限量时核对候选。条件唯一不参与筛选或排序，不能据此推断唯一命中、数据库已保护或采用了索引。
- `candidate.input` 和 `candidate.output` 按批准路径给出来源。分页参数和总数都指向 `action.page`。直接投影的 source 对应 `uses[].path`，可核对别名、关联两端、实际筛选和独立排序用途。内部模型、字段及原行只供获准的构建侧核查，不能交给客户端。
- `candidate-only` 只说明该候选与指定范围一致。核对摘要不能证明批准方身份、实际发布、用户授权、调用或送达。请从可信来源取得检查文件。候选查询不接收执行记录或核验报告。

### 分组游标查询

- 可省略的 `cursor`、`pageSize` 和必有的 `next` 追到父页 `action.page`。首屏省略游标，空页和末页的 `next` 为 null。客户端原样传递游标，由服务端核准。
- 按完整路径核对父行与预览的每个公开字段，同名字段须分别追到各自投影。批准数组名不能代替批准数组内的字段。
- 计数来自 `action.aggregate` 的合格行集合，合计沿 `action.aggregate.sum` 查字段。组内后续标志追到 `action.preview`。预览长度取计数与每组上限的较小值，计数超过上限时组内仍有更多。该标志不能判断父页是否结束。
- 计划只有执行点时，`span` 保留该执行点。候选核对不证明某次响应的计数、预览或续读结果正确。

### 回执候选的受信核对

`ApiGraph.bindReceiptCandidate` 按同一目标端核对完整集合、逐根核对资格和连续历史。创建还须核对存储安装与原父键，分别校验父项字段、子项字段及按原序返回的主键。实装核对包含 `receipt.js`，创建另含 `creation.js`。缺少安装证据时保留未知。

`receiptLookup` 标出单次独立核对。按这次调用的 `receiptStatus` 和 `resultDelivery` 区分服务端已提交、记录了响应和未观察到结果。不能从原提交的命中行推断恢复结果已送达。

### 受控更新的成功审计

对同版、承诺回执的受控直接更新，宿主通过 `ApiGraph.bindAuditObservation` 绑定环境、认证域、应用、目标、构建、操作和追踪号。每次读取都要重新核权。宿主在受限端核实本次实际受理、执行尝试、事务及各项授权依据，按同一次观察提供引用。Graph 只核对阶段和原项对应关系，不交付受限身份、授权路径或正文。

已提交、已登记、已导出和业务结果已交付分别取证。锁定和更新须覆盖所有原项且不重复，登记下标按输入顺序给出。回滚本身无法判定是否由审计失败引起。缺少独立证明的阶段显示 `unknown`，核对回执的只读轨迹不能充当原执行。

### 无回执命令的离线合同

集合更新、按版本删除和互斥更新须单独批准根操作，在批准项中显式指定 `kind: "command"` 和每个输入、输出路径。候选须明确给出 `recovery: null`。读取批准不含写入权限。这个离线入口拒绝创建和声明回执的命令。

- 沿 `candidate.input[].source` 找到 `uses`。普通集合更新的主键和旧版本是必填的相等条件，各需 `filter`。其余项对应可选赋值，只有实际提交的列才需写入。跨包时由根操作承接授权和事务，沿 `serviceCalls` 查实际提供字段和执行点的模块。
- 删除只批准主键和旧版本。删除计划没有回执字段，Graph 不向计划补写。模型删除权、获准行范围和两列筛选权由服务独立核对。
- 互斥更新的根输入只有判别字段。按声明键查各支独立批准的主键、版本和赋值路径。每项三列均必填，是否可空按原字段判断。整批只选一支，分支没有独立授权、路由或事务。
- 金额的 `currency` 指向同一输入行的币种公开名。沿 `currencyRead` 核实原币种的独立读取要求。客户端不能推算旧值。是否实际读取、更新和提交，须另查同版执行记录。
- 删除和互斥更新不批准输出字段，候选的 `void` 只约定确认完成。普通更新可按 `list` 读回主键和新版本，按原主键升序，条数受输入批次上限约束。结果投影、读回筛选和排序分别核权。读回再次使用的主键不增加输入路径。
- `COMMIT_UNKNOWN` 表示提交结果仍待核实。候选不能证明已执行、未提交或可跨进程恢复，不能据此重发命令。

## 从分页操作反查页长

在有权读取提供方源码的工具中，将同次编写的 `facts` 和原计划一起装入 `new SourceGraph(facts, new ApiGraph(plan))`。调用 `graph.query({ revision: facts.revision, roots: [{ span }] })`，可从入选操作的声明、执行点、请求工厂或显式页长表达式反查 `apiPage`。具名请求还可从原声明或操作的实际实参查起。共享工厂会列出多个操作，用 `nextOffset` 续查。

命令行使用 `nowui graph --facts facts.json --plan plan.json --query "$query"`。`query` 沿用源码查询的 JSON，`revision` 取编写修订，`span` 可取 `facts.apiPages.pages` 中的 `requestSpan`。仅提供 `--facts` 时查独立源码关系。提供方联查不混入消费候选、生成目录或执行记录。

`page` 保留编译器给出的原位置，`effective` 给出该操作在计划中的有效默认页长和上限。缺少某个选项的位置不能证明沿用了公共默认值。表达式原文由同版编译器和宿主核对，Graph 不重新解析。没有同版依据时仍可独立查询声明和引用。

换稿时调用 `graph.update(previousRevision, facts, new ApiGraph(plan))`。同版更正只传原文件的引用替代事实。具名实参或页长常量的引用失效会撤下对应关联，受影响的位置须从首页重查。

## 从一次操作反查原行

使用编译器实际输出的 plan.json 和获准查看的 Server JSON Lines 记录。把示例占位值替换为计划里的 revision、buildId、操作永久身份和响应头 X-NowUI-Trace。只查编译结果时省略 traceId 与 --traces。

Graph 按原字段顺序将 `buildId` 置空，用紧凑 JSON 的 SHA-256 核对计划。普通计划不符时仍可查静态声明，执行、采样和核验会返回 `build-mismatch`。关联候选也要求计划一致，关联迁移或切换的执行证据须同时核实前后两版。

```sh
node packages/graph/dist/cli.js graph --plan plan.json --traces traces.jsonl \
  --query '{"revision":"输入版本","buildId":"构建标识","roots":[{"operationId":"操作身份","traceId":"追踪号"}]}'
```

- `origin` 给出声明和执行位置。`uses` 中每项的 path 从该操作开始，分别追到投影、条件、排序、键、版本和赋值。join 保留两侧的键。筛选和写入按实际出现的输入参与，键和版本用于匹配。静态结果只描述所需用途，不能证明某个身份已获准。实际行范围和拒绝原因需要另查获准的授权或响应证据。
- `execution` 按构建、操作和追踪号核对。statements 的 paths 对应 uses 的 path。inputIndexes 是本次请求的原项下标，matchedIndexes 是核对成功的原项。回滚时即使命中也不能算提交。unknown 仍需核对。sqlCount 只计交给驱动的顶层业务 SQL，库内工作、事务控制和网络往返不在此范围。
- 反查源码时，以 `span` 为起点，提供 `file`、`start` 和 `end`。用同版原文和项目相对路径，按 UTF-16 码元左闭右开定位。没有对应源码时只交付位置，不能借当前文件还原旧代码。

按模型和字段身份查 `orderSites`，可以找到普通分页和有界列表中使用该列排序的位置。`direction` 表示排序方向，可空排序键的 `nulls` 为 `last`。执行记录不保存行值，核对某次请求的实际顺序还需要同次响应。

## 核对主键集合的缓存读取

`ApiGraph.bindCacheObservation` 只核实与[本地缓存](../../crates/runtime/README.md#主键集合的本地缓存)匹配的成功读取。宿主核对当次应用、构建、根操作、目标、认证域与追踪号。按请求位置和实际来路关联每个不同键，隐藏实际键、缓存索引及授权主体。原始输入数量、不同键数、获准键数和最终返回行数分别计算。

回源时核对实际一条集合查询的来源列、筛选、参数、绑定元素及库内返回行数。全部命中或共享其他加载时可以没有业务查询。宿主单独证明授权、版本、原项对应、共享与交付。缺少某项证据时对应结论为 `unknown`。普通执行记录仍遵循原有的查询核对规则。

## 核对任务进度与计划触发

受信宿主独立核查阅权、安装范围、原任务和来源修订。`bindWorkerObservation` 按原位置核已提交的连续前缀，分开统计成功、拒绝和未处理项。跨页须先核同一前缀，审计编号只在本次观察内有效。缺少分段审计时不从当前领取代次反推旧段的持有者。

`bindScheduleObservation` 单独绑定计划、修订和时区规则，只接收登记结果或历史页。时间用十进制微秒字符串表示。计划时刻、登记、首次交接开始和首段效果开始时间分开显示。缺少首次开始记录时保留未知。宿主核实触发、任务与游标同事务提交后才能提供确认。关联进度还须按原触发找到实际任务、核对到期时刻并独立取得查阅权。预览和外部投递均不属于这两项观察。

### 核对直达消息

`bindMessageObservation` 每次绑定同一任务的一个原项和一条获准路径。宿主按原记录、分段审计与受信目标核对生产登记，按同一代次的完成标记与本地效果另核消费提交。两处各自缺证时保留未知。隔离或重投只更新原路径的观察，不能用另一消费者的完成记录证明本项已交付。

## 从普通分页查关联展示

用源外键、目标主键或目标字段的身份查询 `projectionSites`。同一目标字段可以经不同外键展示，沿 `join.from` 和 `join.to` 区分路径。`join.projection.nullable` 表示整条路径是否可空。`nullCheck` 指出判断外键是否为空所需的读取权限。它不会把外键加入响应。

这些位置只能说明查询需要哪些权限。执行记录没有逐行授权依据时，不能据此判断某一行的关联是否存在或可见。

## 从普通分页查关联存在条件

按根操作查 `uses`，或用 `paging.span` 反查该页的投影、筛选、关联和排序。沿每处 `exists.span` 可单查这次 `whereExists` 使用的外键和谓词。比较式和字段各有原行，分别保存在 `span` 和 `reference`。

- 同一操作内，`exists.index` 相同的条件必须由同一条可见子项满足。两次调用的下标不同，即使用相同外键，也允许由不同子项满足。每组至少一项，连同普通筛选合计最多 64 项。
- `exists.rowModelIds` 标明需要行权限的父、子模型。两端关联键见 `join.from` 和 `join.to`。谓词需要 filter 用途。仅参与关联或筛选的子项字段不会变成 read 投影。Graph 不据此判定某次请求已经获权。
- `conditionIndex` 从零开始，先排普通 filters，再按调用顺序展开各组 conditions。可选输入缺省仍保留下标。两个操作即使都记录了 `[0,1]`，也须按各自同版计划核实分组。下标不能证明实际命中了哪条子项。
- 核对分页候选时，沿根操作的 `uses` 查看每次存在判断。只有请求中声明并获准的筛选才能进入 `input.fields`。两项查询即使公开合同相同，也不能互换条件分组、外键或来源位置。

## 从返回字段查单行、键集和限量读取

按操作查询后，取 `bounded.resultSpan` 或 `origin.execute` 作为源码起点，可反查投影别名、原模型字段、条件与排序。授权按原字段检查。以下读取方式都不计算总数。

| `bounded.bound.kind` | 读取依据 | 同版执行记录 |
| --- | --- | --- |
| one | 完整主键等值，`onMissing` 表示要求命中 | `inputCount` 为 1。成功时 `resultCount` 为 1，允许空结果且未命中时为 0。失败时省略 |
| uniqueOne | `group` 指向完整唯一组，`whereSpan` 指向查询条件，`rowKey` 指向控制行范围的主键 | 条件按声明键序从 0 编号，判空条件排在最后。`onMissing` 与 `resultCount` 的规则和主键查询相同 |
| keySet | 主键集合，保留输入下限、上限和可选排序 | `inputCount` 按原始键数计。空集获准后零 SQL，非空集一条。重复键不增加结果行 |
| uniqueSet | 从 `itemsSpan` 追到请求数组，从 `whereSpan` 追到同一次 `some` 中的所有比较 | `inputCount` 保留原始项数，`bindingElementCount` 统计实际绑定的全部元素。条件编号按唯一键声明顺序排列 |
| limit | 稳定排序和数量上限。按常量位置可查排序来源 | `inputCount` 为 1，交付列表不超过上限。取一条也不表示唯一命中 |

按键查询时，用语句的 `conditionIndexes` 核对实际采用的条件。单个主键、主键集合和单列无条件唯一键都对应 `[0]`。限量查询没有此条件。执行记录只提供本次计数，无法据此确认哪些键重复、缺失或受权限限制。响应数组容量 `resultMaxItems` 与实际交付条数分开，失败或缺少记录时不补零。

上述有界读取每条语句发起一次驱动调用，不执行提交前保护确认。每个输出名、每个键列（或限量）及授权范围各占一个参数槽，判空不占槽。集合按去重后的完整键绑定，授权范围另计。Graph 只核元素数是否落在可能范围内，缺失的计数仍为 `null`。缓存读取按实际回源键单独核对。

要求命中的主键查询和唯一组查询都可以反查错误声明、非空响应字段、局部绑定、判空和失败调用。判断是否触发未命中错误时，须核对同版执行记录的 `declaredError`、全部必要条件、准入状态和实际行数。只看查询失败或零行，无法认定执行了 `api.fail`。

## 从原项查创建和删除

用实际生成的计划和同一构建的记录查询。例如第二个父项的第一个子项用下列起点。

```json
{"operationId":"操作身份","traceId":"追踪号","inputPath":[1,0]}
```

- 父项用 `[i]`，子项用 `[i,j]`，删除和更新用 `[i]`，下标从零开始。创建的 `execution.inputPaths` 来自本次记录。原项与语句通过 inputIndexes 关联，不能根据名称或数据库返回顺序配对。
- 静态 `creation` 标明父子数组、合计上限和两处执行点。`uses` 分开标出生成主键、派生路径、父键传递、子项外键、输入赋值和父键读取。删除按原键和旧版本过滤。创建、删除的模型授权仍需另查，声明恢复要求不证明回执能力已交付。
- `execution.item` 给出原项下标、所属父项、实际语句、命中和事务效果。字段来源区分 input、create-default、generated-key 和 derived-key。显式 false、零和 null 都是已提供的输入。只追踪是否赋值，不记录实际键或输入值。
- 派生值的 `keySource` 指向父项下标和生成主键的字段身份。路径已核实且没有对应语句时为 not-executed。没有路径依据时报告缺口。
- `matched` 为 true 表示该项已核对。只有完整返回的行都已核对，才能把其余项标为 false。驱动未读完或核对中断时，未确认的项为 null。命中后可能整批回滚，提交未知时不重发。

### 从整组读取查范围与版本

从操作的 `collection` 查看范围外键、父主键、唯一组和成员上限。沿 `uses` 中的 `collectionVersion` 回到划定范围的外键，沿成员投影回到另一条外键。`requirements` 列出同一份授权所需的用途。读取要求的编辑资格不会产生写入点。

用实际追踪号核对 `collection` 语句。两项筛选共同确定父行和成员范围。空组会从数据库返回一行，交付的成员数为零。父项未命中时数据库返回零行，还要核对本操作实际记录的声明错误。

核验报告中的 `collectionVersion` 说明哪些关系和写入口受保护。`newWritesProtected` 与 `existingScopesValidated` 分别表示新写入的保护和现有父项的版本覆盖情况。具体版本值、两次写入之间的变化及其他应用的覆盖情况都需要独立证据。

### 区分整组保存的原成员和提交项

从 `save.relation` 核对范围外键与父主键，从 `save.requirements.onInsert` 查看新增目标所需的行范围和关联权限。计划里的两个写入点分别对应删除与新增，实际执行了哪些语句要按追踪号查。

沿 `execution.statements` 查看父行锁、版本锁、原组读取和实际增删。删除的 `currentIndexes` 和 `matchedCurrentIndexes` 指向按成员外键升序排列的原组。新增的 `inputIndexes` 和 `matchedIndexes` 指向本次提交的数组。两边的下标都从零开始，不能按相同下标配对。

核对声明错误时同时查看实际终止点和事务结果。锁查询返回一行只能证明取到了记录。确认成员和版本如何变化还需要提交前后的状态。

### 从删除项查共同锁

按 `lockId` 查锁声明及使用它的操作，按外键身份查哪些原项提供了候选键。同一目标主键可以对应多个外键角色。核对 `action.lock` 时，要同时确认源外键和目标主键。声明只说明计划保护什么，批准范围须沿同版核验报告的 `deleteLocks` 独立确认。

跨包删除的 `serviceCalls[0].lock` 保留根调用的实参、提供方的形参和类型中引用锁的位置。共用一把锁的入口分别核对根操作的批准和追踪号。资源下标只在本次请求内有效，不能用两个请求中相同的下标判断它们是否竞争同一资源。

按原项分别查 `lockCheck` 的归属匹配、`lockAcquire` 的父资源及 `delete` 的锁后匹配。前两步都命中，删除仍可能未命中。只有结合删除命中和根事务提交结果才能确认实际删除。记录缺失时保留未知。

### 从命令结果查来源和提交前核验

有输出的根命令用 `result` 给出数组名、容量、声明位置 `span` 和返回位置 `returnSpan`。沿 `uses[].resultName` 找到对应数组，`output` 标明行内公开字段名。用模型和字段身份查 `resultSites` 可从原列反查这些用途。

- 创建按原父项顺序交付生成键，`order` 为 `parentInput`。子项参与整批核验，不单独占用结果行。
- 更新按主键升序交付原键和新版本，`order` 为 `keyAsc`。`readBack` 的 `inputKeySpan`、`keySpan`、`execute` 分别指向收集原项键、筛选主键和读取列表的位置。读回要核对行范围、投影的 read、主键的 filter 和 order。复用已核对的写入返回值不会增加一条读取语句。

按同版操作和追踪号核对 `execution`。无输出的命令以 `resultDelivery: "noOutput"` 标明。有输出时分别看三项。

1. `resultCheck` 只在记录明确给出时标为 `passed` 或 `failed`。可以证明未进入检查时为 `notReached`，证据不足时为 `unrecorded`。检查与原项命中或事务终态矛盾时报告缺口。
2. `outcome` 标明事务终态。核验通过后仍可能回滚或提交未知，不能据此重发。
3. `resultDelivery` 在提交确认且服务记录了相符的条数和响应字节时为 `responseRecorded`，缺少观察时为 `unrecorded`，未确认提交时为 `notReturned`。条数和字节不能证明核验通过、客户端已收到结果或已提供持久回执。

核验通过且有已提交的响应记录时，按原项查 `execution.item.result`。创建的 `index` 是原父项下标。更新结果按实际主键排序，记录不含键值，`index` 为 `null`。

### 从原字段核对取值范围和创建默认值

用 `modelId` 和 `fieldId` 查字段声明，再用 `field.span` 反查赋值和投影。普通整数的 `min`、`max` 保留实际声明，未声明的一端按安全整数边界核对。可空性见 `nullable`。没有 `createDefault` 表示未声明默认值，属性存在时保留声明值，包括 `0`、`false`、`null`、空串和文本 `"null"`。普通文本按 Unicode 码点核对模型长度上限，创建默认值不进入客户端候选。

按原项定位到本次语句后，`paths` 标明实际写列，`defaulted` 标明创建时缺省的列。创建输入从未开放的列直接指向模型默认值。缺省列不计入用户提交的写列。更新的 `omitted` 列表标明本组省略的赋值，更新不会回填创建默认值。具体落库值须另核同版状态，不能从声明或列名推断。

### 从字段反查请求里的局部限制

按 `modelId` 和 `fieldId` 查询，`fields` 保留原声明，`inputSites` 列出该列的局部限制和互斥分支用途。操作的 `uses[].inputConstraint` 只保留 `.with()` 的显式设置。用 `sourceSpan` 查请求里的原字段名，用 `span` 查限制对象，用 `input.span` 查执行表达式。三处都能回到同一字段身份和具体用途。

文本长度按 Unicode 码点核对。局部筛选限制不改变返回投影的上限。沿 `candidate.input[].source` 和 `candidate.output[].source` 分别核对。整数输入未指定的一端沿用模型边界。`nullable: false` 排除空值，是否允许缺项由 `input.optional` 决定。创建缺项的默认值仍来自模型，更新缺项不赋值。

### 查集合更新的前置状态

沿 `action.precondition` 查原行的布尔列、比较值和 `filter` 用途。这个条件本身不增加请求字段或赋值列。原币种核对和每组更新分别记录自己采用的条件，下标 0 指向本次声明的状态比较。

用 `preconditionSites` 定位条件，再按每条语句的 `conditions` 核对是否有记录。缺少下标时，不能用其他组的记录补证。未命中时，单凭命中下标无法区分键、版本和状态哪一项不符。已命中的原项还要核对根事务是否提交。

### 从互斥命令查整组输入和原项

`variantCommand` 只有一个根操作。用 `variant.span`、`variant.tagSpan` 或 `origin.execute` 分别从声明、判别字段和判断条件查两支。用 `variant.branches[i].span` 或该支的 `execute` 单查分支键和执行点。下标按当前计划的条件命中支、其余支排列。跨版本比较要核实根操作、输入路径、分支键和字段身份。

每支的主键、旧版本和赋值都必须提供，可空字段允许显式传 `null`。普通局部更新仍允许省略赋值。按 `execution.branchIndex` 关联同版 `uses` 与 `systemWrites` 中同一下标的要求，再核对实际语句、命中和根事务终态。授权用途只说明本支所需权限。

沿用原项查询 `inputPath: [i]`。整批校验拒绝且确认错项时，`execution.invalidInputPath` 用声明路径和原下标指出位置。未识别分支且零 SQL 时，`branchIndex` 为 `null`。有 SQL 却缺分支下标、列集不符或原项不全时报告缺口。不能用列名推断选支，也不会保存用户提交的判别原文或行值。

### 从系统字段查维护和读取位置

每个模型末尾的 `version`、`createdAt`、`updatedAt` 共用模型声明的源码位置。用 `modelId` 和计划里的 `fieldId` 查单列，沿 `systemSites` 回到投影、旧版本匹配或系统维护位置。`field.system` 标出只读属性和取值类型。两列时间均为非空 UTC 瞬时，传输保留六位微秒。读取每列分别需要 read 权限。

操作的 `systemWrites` 描述计划要求。父项和子项创建时分别初始化版本，两列时间取同一可信时刻。更新用旧版本匹配，同一条语句维护版本和 `updatedAt`，保留 `createdAt`。时间不能代替版本，时钟也不保证严格递增。

系统维护列不计入用户提交列或创建默认值。沿原项查实际更新和事务终态，列值是否按约定生成、保留或回滚还要核对同版状态快照。旧表补列另需历史来源和回填依据。

## 从分组结果核对查询工作量

`grouped.missingError` 是本版分组查询在汇总或预览缺失时声明的错误。用 `grouped.sites.fail` 反查时，`groupStep` 的 `declaredError` 给出该处 `api.fail` 使用的错误码。这里只能定位调用，不能证明某次请求实际返回了这个错误。

声明的错误码须为 1 至 63 个 ASCII 字节，以大写字母开头，只含大写字母、数字或下划线。查询和命令候选里的框架错误码均不可重复声明。`CANCELLED` 也由框架保留，当前候选不公开它。

用分组操作的永久身份查询。沿 `grouped.sites.result` 查结果映射，沿 `lookupTotal` 与 `lookupPreview` 查按键取值。用这些 span 反查时，`use` 标出条件、投影、关联键、汇总与排序的源码位置，stages 标出每次使用所属的读取阶段。计数来自合格行集合，求和另有列来源。每组的 limit、itemsName 和 hasMoreName 来自预览声明，独立于父页游标。

执行记录按顺序核对父页 parentPage、页内汇总 groupTotals 和每组预览 groupPreview。一次成功读取只允许父页一条或完整三条。各语句的 execute 指向执行位置。仅据这些记录不能证明驱动往返、实际扫描行数或多个语句使用的数据库快照。

普通分页中，`input.optional` 表示输入能否省略，`input.whenNull` 表示显式空值会触发判空还是被拒绝。两项都来自计划，不能据此推断某次请求的实际值。

用局部常量向 `wherePresent` 传参时，`inputAlias.span` 指向常量声明，`inputAlias.sourceSpan` 指向原输入属性，`input.span` 指向实际传参处。从这三处都能查到同一个条件编号。

每条读语句只按实际记录的 `conditionIndexes` 反查条件。分组读取按共享 conditions 从零编号。结果中 `conditions.applied` 列出已采用项，`skipped` 只列可选筛选。遗漏必需条件时 `missingRequired` 为 true，`missing` 列出缺失项及其原行。缺记录返回 conditions-unrecorded，越界或重复返回 invalid-condition-index。静态条件的常量取自计划，运行记录不需要请求字段值。

按[服务端记录口径](../../crates/server/README.md)核对工作量。未观测或未完整取得的计数为 `null`。实际记录的零保留为 `0`。

| 查询结果 | 核对内容 |
| --- | --- |
| `execution.inputCount` | 直接更新和删除按记录保留超限项数。缺失为 `null`。`inputCountScope` 为 `processed` 时只知道已处理的项数，不能据此断定原数组为空 |
| `execution.connection` | `waitMicros` 和 `heldMicros` 分别记录等待与占用时间，单位为微秒。`disposition` 记录归还或弃用。没有观测时为 `null`，连接状态不能证明提交结果 |
| `execution.sqlCount`、`driverCallCount` | 顶层业务语句和实际驱动调用分别计数。不能由其中一项推出另一项 |
| `execution.protectionCheckCount` | 根操作提交前实发的保护确认次数。已发出后超时仍计一次。与业务驱动调用、后台复核分开，未记录时为 null |
| `execution.groupCount` | 分组查询按页内父键计，更新按实际列组合计。遇到冲突时可能有尚未执行的组 |
| `execution.resultCount`、`responseBytes` | 顶层列表长度和 HTTP 响应正文的字节数。204 两项均为零，错误响应也可能有正文。不能推断实际送达 |
| `statements[].parameterCount`、`bindingElementCount` | 参数槽和实际绑定元素。数组占一个槽，按长度计入元素 |
| `statements[].rowCount` | 驱动完整返回的行数，可能包含翻页预读、总数或更新回读。流中断时不补算 |

## 从按合计排序的全局前几组查来源

按根操作或返回位置查 `aggregateQuery`。沿 `aggregate.whereSpan`、`groupSpan`、`limitSpan` 分别回到筛选、分组和决定前几组的排序。

- `aggregate.rowModelId` 是获准贡献行所属的模型。分组键本身直接返回，需要 read。用外键分组不读取它指向的模型。条件需要 filter，键与合计来源列各需 aggregate 和 order。
- `orderSource` 指向本操作中同一份合计或分组键。先按合计降序，空值排在最后，再按键升序。按计数位置查入选行的筛选和分组依据。计数为非空 Int64。合计沿用原列的可空性，`aggregate.sum.nullable` 为真时，整组该列都为空仍有正计数，合计为 `null`。含可空合计的查询暂不生成客户端候选。
- 无输入的读取候选按实际 `limit` 核对 `maxItems`。沿 `candidate.output` 查组键投影、计数声明和合计原列。只有已形成的组才会返回，因此计数下限为 1。合计和普通 Int64 列保留完整的有符号范围。
- `aggregate.extrema` 逐项给出运算、结果名、原字段身份、范围和可空性。`span` 定位响应属性，`reference` 定位引用的原列。按原字段查 `aggregateSites` 能分别看到最小值和最大值。极值无法说明其他字段来自哪一行。含极值的查询暂不生成客户端候选。
- 同版读语句的 `kind` 为 `aggregate`。`columns` 先列分组键和合计来源列，再按声明顺序列出各极值的来源。同一列用于两次运算时保留两项。核对必需条件下标和 `limit`。结果中的 `resultCount` 只计交付组数，不能据此推断扫描行数、库内产生的组数或限量实际发生的位置。

## 查无分组总计

在 `totalQuery` 中，沿 `total.whereSpan` 和条件查计数范围，沿 `total.count.span` 查计数声明。计数统计行，没有对应的物理列。`total.sum.span` 定位合计声明，`total.sum.reference` 定位原列。若同一列也参与筛选，可分别查到 `filter` 和 `aggregate` 两种用途。

成功时，`total` 语句的 `rowCount` 和响应的 `resultCount` 都为 1。贡献行数看响应中的计数值。仅凭这两个记录值无法判断有多少行参与合计。

## 从独立计划采样查回源码

使用 [Server 的脱敏采样](../../crates/server/README.md#独立采样)和配套核验报告，每行一份 JSON。采样与 HTTP 请求可在同一批查询中分别指定起点。每个采样起点都须提供自己的操作、样本和核验编号，不能附加追踪号。

```sh
node packages/graph/dist/cli.js graph --plan plan.json --samples samples.jsonl \
  --reports reports.jsonl --traces traces.jsonl \
  --query '{"revision":"输入版本","buildId":"构建标识","targetDigest":"预期目标摘要","roots":[{"operationId":"操作身份","sampleId":"样本编号","verificationId":"采样核验编号"},{"operationId":"操作身份","traceId":"追踪号"}]}'
```

- `kind: "explain"` 只描述独立样本。核对 `protection` 确认报告与目标。缺报告、错目标或核验冲突时只保留样本自身的记录，不能证明来自预期数据库。样本换版、操作或核验编号不符及同号内容冲突会返回缺口。
- `preparation` 是为采样先执行的读取，`plans` 是目标语句。按各项 `execute` 回查原行，`paths` 对应计划字段用途。采样预览时先取父页和汇总。准备和目标的语句数与驱动调用数分别取各自记录，不计入 HTTP 请求。
- `aggregate` 只分析一条全局合计语句，无准备读取。`plans[0].aggregateSource` 给出同版分组键、合计、排序来源和限量位置。实际排序方法、空间和限量前后的行数须分别查对应的采样节点，未采集时保持未知。
- 金额更新在 `plans` 中依次估算 `currencyCheck` 和各组 `update`。同一原项可先核对再赋值，不能在两个更新组重复。估算不提供实际命中、`currencyChecks` 或提交结果。
- `nodes` 以 `planIndex` 对应目标语句，`parentIndex` 指向同一样本中的父节点。每份样本最多 256 个节点，每页至多 32 个。续查时把 `nextOffset` 作为起点的 `offset`。
- `metrics` 保留 PostgreSQL 的节点类型和计量名称。估算行数看 `Plan Rows`。只有 `analyzed` 为真时才查 `Actual Rows` 与 `Actual Loops`。更新仅估算，不代表命中、写入或提交。排序空间单位为 kB，临时块读写另列。父子节点的累计值不能直接相加。缺测值保留未知。
- 对照固定页长和每组预览上限的不同基数时，按各自样本分查父页、汇总和预览。响应字节只取对应 HTTP 请求的完整记录。独立样本不能证明该请求的库内行为、物理往返或额外开销。

## 反查外键角色、组合唯一和普通索引

按 `modelId` 查模型，可用同模型的 `fieldId` 限定某个字段及其参与的组合。字段与组合共用同一分页预算。省略核验编号时只查声明。

```sh
node packages/graph/dist/cli.js graph --plan plan.json --reports reports.jsonl \
  --query '{"revision":"输入版本","buildId":"构建标识","targetDigest":"预期目标摘要","roots":[{"modelId":"模型身份","fieldId":"字段身份","verificationId":"核对标识"}]}'
```

- `fields` 保留字段身份和列名。外键的 `targetKey` 指向目标模型与主键。用目标主键的声明位置反查 `foreignKey`，从 `from.id` 区分同一目标的不同角色。外键声明本身不能证明查询访问了目标表。
- `keyGroups` 区分无条件唯一 `unique`、条件唯一 `partialUnique` 和普通索引 `index`。用组合声明、成员访问或字段声明的源码位置反查 `keyGroup`。成员位置按 `memberIndex` 从零编号。改名按所属模型与永久字段身份追溯物理列变化，同名重建不沿用旧身份。
- 每组 1 至 32 个非空持久字段。同一模型、同一条件下，主键、唯一组合和普通索引不能重复声明相同列序。不同列序及反查所需的单列索引可独立声明。
- `protection.models` 分查 `unique`、`partialUnique` 和 `indexes`。外层组合按集合比较，只有同类、同字段身份、同列序和同条件的组合进入 `matched`。`unconfirmed` 是本次未核准的声明，`additional` 是报告中的其他组合。显式空数组表示已核对且无符合组，缺记录为 `key-groups-unrecorded`，重复、外来成员等无效记录为 `invalid-key-evidence`。
- 声明任一类组合都需要无条件唯一核验 `unique`，声明条件唯一还需要 `partialUnique`。缺证时返回 `unique-evidence-missing`，整体保护与具体唯一组合证据冲突时返回 `inconsistent-protection`。两种缺口都保留报告和逐组比对，不给出准入结论。
- `indexDifferences` 单列普通索引的访问成本差异，与阻断原因 `differences` 分开保留，不改写新写入和存量状态。索引匹配也不能证明查询实际选用了该索引或成本达标。

### 从空值条件查保护范围

用唯一键成员或判空字段的身份查询同一条件唯一组。`predicate.span` 指向判空表达式，`predicate.fieldSpan` 指向其中的字段访问。这两个位置和原字段声明都可反查 `keyPredicate`。投影保留 `instant` 和可空性，Graph 不采集实际时间值。

仅在满足判空条件的行中核对键组唯一性。核验按 `isNull` 与本模型的可空字段身份匹配。若同列改为全表唯一，查 `unique.additional` 和 `partialUnique.unconfirmed`。用 `.one()` 读取时，按声明键序核对每项等值和最后的判空条件。实际约束是否生效须另查同版核验报告。

### 从枚举键查到投影和语句

沿用同一构建的 `revision` 和 `buildId`。在 `roots` 中用 `modelId` 指定所属模型。

1. 指定 `fieldId` 查该字段声明的 `enumValues`，和字段、组合共用分页。加上 `enumKey` 精确查一个成员。成员按所属模块、模型、字段和解码后的键识别，大小写和 Unicode 原样保留。同名异源的键不会合并。当前定义缺少该键时返回 `enum-key-not-found`。
2. 用成员的 `span` 查字符串字面量，`enumValue.declaration.field.span` 指向声明。再查字段声明上的 `use`，可追到使用该字段的投影和公开别名。反查投影时，`use.span` 指向整项，`use.reference` 指向源字段引用。删除一个键前还须核对旧数据、任务及其他消费者。
3. 用操作身份和追踪号查本次执行。语句的 `columns` 按源字段名和顺序核对，沿 `paths` 查同版投影。合法键集合不能证明返回了哪个键。对可空 `int64`，实际是否返回 null、是否无损编码须另验。Graph 不读取响应行值，也不能单凭列名证明同名列的来源或驱动编码。

### 反查小数精度、金额和币种

按 `modelId` 和 `fieldId` 查原字段。小数的 `decimal.precision` 和 `decimal.scale` 分别表示总位数和固定小数位数。普通小数没有币种绑定。

- 从金额或币种字段都可查 `currencyBindings`。每项给出金额字段、币种字段和原字符串字面量的 `span`。按该位置或任一字段声明查 `currencyBinding`，可区分共用同一币种的多个金额。
- 从上述位置或两侧投影反查 `currencyProjection`。多个金额共用币种时，按各自投影查原金额列和同一币种列。金额用途的 `currencyPaths` 指向同一读取阶段、同一关联角色下的币种用途。各列都须单独取得读取权限。
- 从任一声明、币种引用、赋值或原项取值位置查 `currencyUpdate`。`binding` 说明字段关系，`amountWrite` 和 `currencyWrite` 仅在命令允许赋值时出现。只改金额也要读取原币种。币种可变时，按模型查所有共用金额，包括未列入 `set` 的金额。赋值用途上的 `currencyRead` 给出原币种字段、所需的 read 权限及共用金额数。
- 用同版操作和追踪号核对语句中的源字段名、列序和 `paths`。声明和语句无法证明实际金额、币种、编码或是否发生舍入。零条业务 SQL 不能定位缺少哪项权限。

查询更新原项时，给出 `operationId`、`traceId` 和 `inputPath: [i]`。

- 首条 `currencyCheck` 计入业务 SQL 和驱动调用，赋值分组数另计。它的 `paths` 指向行键和旧版本，`reads` 给出所核对的币种字段。`execution.item.currencyCheck.matched` 只说明预读时键和版本的匹配结果。
- `currencyChecks` 按原下标和币种字段身份列出该组提交的列及赋值路径。`retained` 表示未传币种，`same` 表示显式同币种，`changed` 表示换币并给出全部共用金额，`incomplete` 表示换币缺项。已查无匹配时保留显式空数组，缺证为 `null`。
- 实发更新查 `execution.item.statementIndex` 和 `fields`，事务终态查 `execution.outcome`。预读后整批回滚且未发更新时，原项仍是 `not-executed`。仅凭提交列不能断定币种变化。

对照编译器 `diff` 的前后构建，按字段身份及各自的 `beforeSpan`、`afterSpan` 查询。`decimal` 变化要分别看小数位和可用整数位，两者任一减少都可能损失存量精度。放宽时仍需核对旧读者、固定小数位编码和回退。`currencyFieldId` 变化要核实存量组合、在途写入及消费者。迁移提议不能证明已完成存量检查或执行。

## 核对数据库保护

从获准核对的目标部署记录取 `targetDigest`，提供同版执行记录和运行时输出的核对报告。每行一份 JSON，不混入普通服务日志。

```sh
node packages/graph/dist/cli.js graph --plan plan.json --traces traces.jsonl --reports reports.jsonl \
  --query '{"revision":"输入版本","buildId":"构建标识","targetDigest":"预期目标摘要","roots":[{"operationId":"操作身份","traceId":"追踪号"},{"modelId":"模型身份","verificationId":"核对标识"}]}'
```

操作只采用对应追踪号携带的 verificationId，再核对目标、构建、模型、表和每列身份。模型起点可单独查该次快照，不推断请求执行。省略核对标识时仅给出静态模型及字段声明。

- `protection` 分开列出新写入保护、存量验证和差异。报告的 snapshot 和 checkedAt 属于数据库准入核对，不能当作业务查询快照或当前保护状态。
- `execution.verificationStatus` 为 notReached 时尚未进入准入，unavailable 表示已进入但未取得有效报告。checked 同时给出 verificationId 和 verificationAllowed。数据库准入后仍可能因输入或权限被拒绝。
- 本次请求观察到失效时，`execution.protectionFailure` 给出 guardClosed、guardUnconfirmed、expired、targetChanged、refreshTimeout 或 refreshFailed。入口放行后再失效仍保留原报告和放行决定。以 `outcome` 核对效果，不能据失效推断已回滚。
- `--reports` 可同时提供独立的 protectionInvalidated 记录。只有 buildId 和 previousVerificationId 匹配核对报告时才附在 `protection.invalidation`。observedAtUnixMs 仅是观察时刻。新查询可看到追加事件，旧页仍按原依据重试，不改写此前任何请求的结果。
- `protection.admission` 为 executed 时有同次业务 SQL 证据。blocked 表示报告阻断操作，allowed 表示明确放行但未发出业务 SQL。单查报告为 snapshot-only。
- 旧记录缺少状态时不补写。只有编号、报告未阻断且没有业务 SQL 时为 unconfirmed。状态与编号都缺失时为 verification-unrecorded。证据互相矛盾时返回 verification-conflict 或 admission-conflict，不从 HTTP 状态码推断。
- 未提供目标、构建不符、列映射不符、报告冲突或缺失均返回缺口。不按时间邻近或相同表名补证。

## 从迁移提议查两版声明

在目标版本的 `ApiGraph` 上调用 `traceMigration(previous, diff, changeIndex, offset?, evidence?)`。传入前一版索引、编译器的完整差异报告和对应提议的 `changeIndex`。下标从零开始，只指向该报告的 `changes`。两版构建顺序必须与报告一致。续页沿用原报告和同一下标，传回 `nextOffset`。

按永久身份分别核对两侧的实体类别、所属模块和模型、源码位置及物理表列。某侧未装配时保留缺口，不能据此断言已删除库表。受影响操作取自编译器给出的两版并集，每侧单独返回选用状态和声明位置。两侧均找不到的操作、重复提议及相互矛盾的位置会被拒绝。

`referencedVerificationId` 只记录差异报告引用的核验编号。迁移提议和阻断原因不证明已获批准、事务已提交或存在可用恢复点。没有独立证据时，`verification`、`execution` 和 `recoveryPoint` 均为 `unknown`。

可选的 `evidence` 接收受信的编译器紧凑原件字节 `diffBytes` 和独立执行器输出 `execution`。优先传执行器的原始字节以核对重复键。传已解析对象时，宿主须先拒绝重复键。原件与查询的差异一致、原字节摘要及两版账本匹配且执行器确认提交时，`execution.outcome` 为 `committed`。此时 `verification.phase` 为 `in-transaction`，表示同一事务内变更后的复验，不证明提交后的持续保护或恢复能力。续页须保留同一份证据。

可选的 `evidence.batch` 只核对一次回填。扩展发布须已确认提交，且执行器的 `copy` 指向同一模型的原列和新增列。只接受 `newInTarget` 对应的字段新增差异（`field`、`presence`）。两列均须为可空文本，显式默认值均为 `null`，长度上限相同且在 1 至 4096 之间。发布和批次的 `batchSize` 须一致，范围为 1 至 100。每批至少一项且不得超过该上限。核对原键、旧版本和命中下标，只返回声明位置及批内状态。`verified` 是快照复核，不能作为单批回填证据。回滚时所有原项均未提交。单批记录不能证明全量完成或可恢复，列值为空也不能证明未处理。

单列普通索引追加时，`traceMigration` 的 `index` 给出应用、模块、模型和原字段绑定，以及列名、字段声明和索引成员位置。将登记后建成的原件传入 `evidence.indexAttempt`，与 `diffBytes` 核对后可查 `indexAttempt.outcome` 为 `created`。最终发布记录另传 `execution`。两份记录须对应同一发布和原件，登记与发布事务须不同。核对通过才返回 `indexOid` 和提交结果。缺少任一份记录时提交状态为 `unknown`，记录矛盾时拒绝归因。交接结果不证明后续仍有效、查询采用了该索引或已有恢复点。

## 普通源码与查询限额

普通源码查询使用 `graph --facts facts.json --query '{"revision":"输入版本","roots":[{"id":"快照内声明标识"}]}'`。facts.json 取自 `Compiler.analyze` 的 facts，也支持上面的 span 起点。快照内标识不能跨版本使用。

### 追踪具名导入的类

从使用处、接收者或已核字段的 `span` 查询。`reference` 给出本次快照的最终声明。`importBinding` 的 `binding.span` 指向实际使用的本地名，`originalSpan` 保留改名前的位置，`moduleSpan` 指向模块字符串。沿 `binding.viaSpan` 逐跳查具名转出。同一位置可能同时列出当前绑定和指向它的上一跳，按 `binding.span` 区分。反查本地名时，每条 `use` 只给一次使用位置和能证明的 `fieldSpan`，多处使用按原规则续页。

没有 `facts.importBindings` 的旧快照仍能查普通引用。缺跳、更正后引用不再唯一或缺少覆盖依据时，保留能独立定位的声明和引用。不能从同名、相同终点或缺少路径推断直接导入、零使用或实际执行。

### 核对文件里的引用

声明起点可加 `file`，指定要检查的引用文件。只有该文件的引用已查完、交付数量相符、目标都能定位并且零匹配时，`verifiedZero` 才是 true。这个结论只对已分析快照中的指定文件成立。未限定文件时只列出已知引用。

调用方应固定工作区原文件、候选成员和草稿。新增文件或更换导出后，仅换修订号并传 `edits: []` 不能证明已重查磁盘。若漏收变更通知，应重取基线并重放获准的草稿，再查询新快照。

`Compiler.analyze` 在 facts 的 `coverage` 数组中按文件交付检查记录。下例只展示结构。实际核对以获准的输入清单和编译器记录为准。部分解析的文件为 incomplete，保留已知位置、生产方和修订。pending 暂不交付引用。未收到记录时标为 unrecorded。三者都不能证明零引用。没有文件筛选时若存在待核文件，结果中会有 `pending: true`。

```json
{"revision":"v10","producer":"@nowui/compiler","file":"项目相对路径","version":1,"status":"checked","referenceCount":33}
```

同一源码下纠正漏报时，用 `graph.update("v10", { revision: "v10", declarations: [], references, coverage: [report] })`。每次只替换一份文件的全部引用。先由原生产方给出 `version: 2, replaces: 1, status: "pending"`，清空该文件的引用。核清后提交 `version: 3, replaces: 2, status: "checked"`、该文件的实测引用数与全部位置。迟到任务不能恢复旧证据。更正中返回 coverage-pending，数量不符或目标缺失时标为 incomplete。CLI 重新打开时应提供更新后的完整快照。

### 重试和续页

一次提交 1 到 32 个起点，每项最多返回 32 个位置或使用点。首页省略 `offset`。重试用原结果的 `offset`，继续用 `nextOffset`，均把返回的字符串原样填入同一起点的 `offset`。更正所依赖的记录或借用其他起点的游标会返回 stale-offset。无关文件和追加的其他追踪号不改变已固定的独立结果。

库调用续页须沿用同一索引实例，迁移查询的前后两个索引都要保留。离线 CLI 每页重建索引，续查须沿用同一组输入路径和对应证据。游标不能证明文件仍是最新版或授予访问资格。宿主须按读者、草稿与授权范围隔离索引。查询 JSON 上限 256 KiB，每个本地证据文件上限 16 MiB。

### 在可信本地宿主中交付源码页

宿主先按可见范围建立 `SourceGraph`，在派发前固定读者、调用和起点。每次新调用使用独立的 `call` 对象。仅当原读者、原授权、这份输入与全部起点仍有效时，核权回调才返回原会话对象。读者身份、图和调用均来自宿主，不能从请求文字或游标取得。

```ts
const session = {
  reader, call, graph,
  query: { revision, roots, signal, deadline, maxPages, maxBytes }
}
const bound = graph.bindQuery(() => authorized(session) ? session : undefined)
const handle = bound?.prepare()
if (handle) {
  // 即使中间需要排队，也只保存句柄。实际交付时再取本页。
  const page = bound?.deliver(handle)
  if (page) send(page)
}
```

起点不带 `offset`。本次调用重试首页仍用 `prepare()`，续页用 `prepare(page.next)`，重试该页沿用同一参数。同页在途只保留一份，句柄只能交付一次。每项的 `index` 和 `unfinished` 均按原起点从零编号。没有 `next` 而 `unfinished` 非空时，还有未读位置。各项缺证仍按 `gap` 解释。返回 `undefined` 时停止这次取页，不能自动切到新图或重发新调用。

`maxPages` 限定实际批量查询次数，重取和同版更正后的重查也扣减。`maxBytes` 累计交付页的紧凑 JSON UTF-8 字节，含续页提示。两者不计量索引内部扫描。余量连各未读起点的必要信息都放不下时，保留 `unfinished` 并省略 `next`。查询不预读下页，续取时若实际明细超出余量，仍会返回 `undefined`。

绝对截止时间 `deadline` 与 `performance.now()` 同单位、同起点，也可把宿主的单调时钟作为第二参数传入。收到撤权或到期通知应中止原信号，结束调用时执行 `bound?.close()`。换版后仍需读获准的历史时，宿主应保留原实例。原实例被换版后，旧调用不能继续。
