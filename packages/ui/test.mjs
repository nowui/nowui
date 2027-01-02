import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { algorithm } from "./theme.mjs"
import { test } from "node:test"
import "./theme.test.mjs"
import "./form.test.mjs"
import "./editor.test.mjs"
import "./number.test.mjs"
import "./protected-input.test.mjs"
import "./rows.test.mjs"
import "./dialog.test.mjs"
import "./time.test.mjs"
import "./pages.test.mjs"
import "./navigation.test.mjs"
import "./state.test.mjs"
import "./tasks.test.mjs"
import "./show-read.test.mjs"
import "./show-host.test.mjs"
import "./restore.test.mjs"
import "./selection.test.mjs"
import "./localization.test.mjs"
import { execFileSync } from "node:child_process"
import { copyFileSync, cpSync, mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { fileURLToPath } from "node:url"

const tsc = fileURLToPath(new URL("./bin/tsc", import.meta.resolve("typescript/package.json")))
if (basename(process.cwd()) === "web") {
  await import("../web/dialog.test.mjs")
  await import("../web/form.test.mjs")
  await import("../web/initial-read.test.mjs")
  await import("../web/number.test.mjs")
  await import("../web/table.test.mjs")
}

test("主题元数据绑定本端交付声明和算法原件", () => {
  const digest = file => createHash("sha256").update(readFileSync(file)).digest("hex")
  assert.deepEqual(JSON.parse(readFileSync("dist/theme.json", "utf8")), {
    target: basename(process.cwd()), algorithm,
    source: digest(new URL("./theme.mjs", import.meta.url)),
    types: digest("dist/index.d.ts")
  })
})

test("仅用交付声明推导本端页面、导航及 TSX", () => {
  const current = basename(process.cwd())
  const other = current === "web" ? "app" : "web"
  const dir = mkdtempDisposableSync(join(tmpdir(), "ui-types-"))
  try {
    function install(target) {
      const path = join(dir.path, "node_modules/@nowui", target)
      mkdirSync(path, { recursive: true })
      copyFileSync(`../${target}/package.json`, join(path, "package.json"))
      cpSync(`../${target}/dist`, join(path, "dist"), { recursive: true })
    }
    function check(source) {
      writeFileSync(join(dir.path, "check.tsx"), source)
      execFileSync(process.execPath, [tsc, "-p", dir.path], { stdio: "inherit" })
    }
    install(current)
    install(other)
    const sdk = `@nowui/${current}`
    writeFileSync(join(dir.path, "tsconfig.json"), JSON.stringify({ compilerOptions: {
      target: "ES2024", lib: ["ES2024"], types: [], module: "ESNext", moduleResolution: "Bundler",
      strict: true, noEmit: true, exactOptionalPropertyTypes: true, noUncheckedIndexedAccess: true,
      jsx: "preserve", jsxImportSource: sdk
    }}))
    check(`
import { application, page, navigate, finishRoute, useState, Page, Text, Button, type Element, t, type Message } from "${sdk}"
import { RadioGroup, CheckboxGroup, Dialog } from "${sdk}"
import { Icon, Image, Input, Switch, Form, FormItem, List, type Resource } from "${sdk}"
import { type Resource as ForeignResource } from "@nowui/${other}"
import { PageSection, Row, Column, Wrap, Stack, Expanded, ScrollView, Divider } from "${sdk}"
import { Text as ForeignText, type Element as ForeignElement, type Message as ForeignMessage } from "@nowui/${other}"

declare const messages: {
  readonly title: Message<"title", void>
  readonly total: Message<"total", Readonly<{ count: number }>>
}
const count = 2
const caption = <Text>{t(messages.total, { count })}</Text>
const title = t(messages.title)
// @ts-expect-error 原字符串不能代替目录成员
t("title")
// @ts-expect-error 无参不传空对象
t(messages.title, {})
// @ts-expect-error 计数不可缺失
t(messages.total)
// @ts-expect-error 计数不接受文本
t(messages.total, { count: "2" })
// @ts-expect-error 空值不是计数
t(messages.total, { count: null })
const extra = { count, other: "extra" }
// @ts-expect-error 展开也不能带入额外参数
t(messages.total, { ...extra })
declare const wrongTarget: ForeignMessage<"title", void>
// @ts-expect-error 同名消息不能跨端
t(wrongTarget)

function Slot<T>(props: { value: T, onChange: (value: T) => void, children: Element }) {
  // @ts-expect-error key 不随业务参数传入
  props.key
  return <Page>{props.children}</Page>
}
const options = { disabled: true }
const content = <Slot key="a" value={1} onChange={n => n.toFixed()}>
  <Button {...options} disabled={false}>Next</Button>
</Slot>
const progress = <Button loading disabled={false} onClick={() => {}}>Next</Button>
const blocked = <Button disabled loading={false}>Next</Button>
declare const visible: boolean, accept: () => Promise<void>, dismiss: () => void
const both = <Dialog open={visible} title={title} onConfirm={accept} onCancel={dismiss}>{caption}</Dialog>
const confirmOnly = <Dialog open={visible} title={title} onConfirm={accept}>{caption}</Dialog>
const cancelOnly = <Dialog open={visible} title={title} onCancel={dismiss}>{caption}</Dialog>
// @ts-expect-error 至少有一个决定出口
const noExit = <Dialog open={visible} title={title}>{caption}</Dialog>
// @ts-expect-error 底部动作不能再用按钮插槽重复声明
const extraFooter = <Dialog open={visible} title={title} onConfirm={accept} footer={progress}>{caption}</Dialog>
// @ts-expect-error 正文只收一个本端元素
const twoBodies = <Dialog open={visible} title={title} onCancel={dismiss}>{caption}{content}</Dialog>
// @ts-expect-error 动作不接收系统事件
const rawCancel = <Dialog open={visible} title={title} onCancel={(event: object) => {}}>{caption}</Dialog>
declare const icon: Resource<"icon", "mark">
declare const image: Resource<"image", "picture">
declare const otherIcon: ForeignResource<"icon", "mark">
const mark = <Icon source={icon} decorative />
const named = <Icon source={icon} accessibilityLabel={title} />
const action = <Button icon={icon} accessibilityLabel={title} onClick={() => {}} />
const labeled = <Button icon={icon} loading>{title}</Button>
const picture = <Image source={image} fallback={image} width={24} height={24} decorative />
const scaled = <Image source={image} aspectRatio={1} accessibilityLabel={title} />
// @ts-expect-error 装饰图标不能重复播报
const duplicate = <Icon source={icon} decorative accessibilityLabel={title} />
// @ts-expect-error 纯图标按钮须具备名称
const unnamed = <Button icon={icon} />
// @ts-expect-error 图标槽不接受任意元素
const arbitrary = <Button icon={mark}>{title}</Button>
// @ts-expect-error 资源不能跨端复用
const cross = <Button icon={otherIcon}>{title}</Button>
// @ts-expect-error 图片不能替代图标
const wrongKind = <Icon source={image} decorative />
// @ts-expect-error URL 不提供资源来源
const url = <Image source="https://example.invalid/" aspectRatio={1} decorative />
// @ts-expect-error 占位尺寸必须完整
const incomplete = <Image source={image} width={24} decorative />
// @ts-expect-error 比例和尺寸不可同时指定
const ambiguous = <Image source={image} width={24} height={24} aspectRatio={1} decorative />
// @ts-expect-error 回退只接受图片引用
const fallback = <Image source={image} fallback={icon} aspectRatio={1} decorative />
const editor = <Input value="" disabled={false} readOnly accessibilityLabel={title} onChange={value => value.trim()} />
const toggle = <Switch checked={false} disabled accessibilityLabel={title} onChange={checked => { const next: boolean = checked }} />
// @ts-expect-error 独立输入须提供辅助名称
const unnamedInput = <Input value={title} onChange={() => {}} />
// @ts-expect-error 独立文本输入缺少值
const missingText = <Input accessibilityLabel={title} onChange={() => {}} />
// @ts-expect-error 只读不改变受控值合同
const missingChange = <Input value={title} readOnly accessibilityLabel={title} />
// @ts-expect-error 不把 null 当作空串
const nullText = <Input value={null} accessibilityLabel={title} onChange={() => {}} />
// @ts-expect-error 变更交付文本，不能接收平台事件
const systemEvent = <Input value="" accessibilityLabel={title} onChange={(event: { target: string }) => {}} />
// @ts-expect-error 独立开关须提供辅助名称
const unnamedSwitch = <Switch checked={false} onChange={() => {}} />
// @ts-expect-error 开关要求 checked
const wrongValue = <Switch value={false} accessibilityLabel={title} onChange={() => {}} />
// @ts-expect-error 开关必须有变更回调
const missingHandler = <Switch checked={false} accessibilityLabel={title} />
// @ts-expect-error 开关交付布尔值
const wrongChange = <Switch checked accessibilityLabel={title} onChange={(text: string) => {}} />
// @ts-expect-error 进度与禁用分开
const busy = <Switch checked loading accessibilityLabel={title} onChange={() => {}} />
// @ts-expect-error 表单提交不属于文本变更
const submit = <Input value="" accessibilityLabel={title} onChange={() => {}} onSubmit={() => {}} />
// @ts-expect-error 显式 undefined 不能代替省略
const unset = <Input value="" disabled={undefined} accessibilityLabel={title} onChange={() => {}} />
const choices = [{ key: "a", label: "A" }, { key: "b", label: "B" }] as const
const radio = <RadioGroup accessibilityLabel={title} options={choices} value="a" onChange={key => {
  const selected: "a" | "b" = key
}} />
const checks = <CheckboxGroup accessibilityLabel={title} options={choices} value={[]} onChange={keys => {
  const selected: readonly ("a" | "b")[] = keys
  // @ts-expect-error 交付的键集只读
  keys.push("a")
}} />
// @ts-expect-error 选项标签不能代替单选组名称
const unnamedRadio = <RadioGroup options={choices} value="a" onChange={() => {}} />
// @ts-expect-error 选项标签不能代替多选组名称
const unnamedChecks = <CheckboxGroup options={choices} value={[]} onChange={() => {}} />
// @ts-expect-error 组名不能代替选项标签
const unnamedOption = <RadioGroup accessibilityLabel={title} options={[{ key: "a" }]} value="a" onChange={() => {}} />
// @ts-expect-error 选中值不能扩大候选范围
const unknownChoice = <RadioGroup accessibilityLabel={title} options={choices} value="c" onChange={() => {}} />
// @ts-expect-error 单选不能传数组
const many = <RadioGroup accessibilityLabel={title} options={choices} value={["a"]} onChange={() => {}} />
// @ts-expect-error 多选不能传单键
const one = <CheckboxGroup accessibilityLabel={title} options={choices} value="a" onChange={() => {}} />
// @ts-expect-error 选择组不使用布尔绑定
const booleanChoice = <CheckboxGroup accessibilityLabel={title} options={choices} value={[]} checked onChange={() => {}} />
// @ts-expect-error 不接受子项重复绑定
const duplicateChoice = <RadioGroup accessibilityLabel={title} options={choices} value="a" onChange={() => {}}>{caption}</RadioGroup>
// @ts-expect-error 当前选择组只支持独立受控模式
const noBinding = <CheckboxGroup accessibilityLabel={title} options={choices} />
const form = <Form initialValues={{ text: "", enabled: false }} onSubmit={values => {
  const text: string = values.text
  const enabled: boolean = values.enabled
  // @ts-expect-error 字段类型不能丢失
  values.enabled.trim()
  // @ts-expect-error 提交快照只读
  values.text = text
}}>{draft => <Column>
  <FormItem field={draft.fields.text} label="Text"><Input /></FormItem>
  <FormItem field={draft.fields.enabled} label="Enabled"><Switch /></FormItem>
  <Button type="submit">保存</Button>
</Column>}</Form>
// @ts-expect-error 提交由表单接收
const doubleAction = <Button type="submit" onClick={() => {}}>保存</Button>
// @ts-expect-error 提交需要正文
const iconSubmit = <Button type="submit" icon={icon} accessibilityLabel={title} />
// @ts-expect-error 不增加重置动作
const resetAction = <Button type="reset">重置</Button>
const twoNames = <Form initialValues={{ text: "" }} onSubmit={() => {}}>{draft =>
  // @ts-expect-error 绑定的输入只使用 FormItem 的标签
  <FormItem field={draft.fields.text} label="Text"><Input accessibilityLabel={title} /></FormItem>
}</Form>
const twoSwitchNames = <Form initialValues={{ enabled: false }} onSubmit={() => {}}>{draft =>
  // @ts-expect-error 绑定的开关只使用 FormItem 的标签
  <FormItem field={draft.fields.enabled} label="Enabled"><Switch accessibilityLabel={title} /></FormItem>
}</Form>
// @ts-expect-error 缺少具名初值
const emptyForm = <Form initialValues={{}} onSubmit={() => {}}>{() => caption}</Form>
// @ts-expect-error 不接受数字初值
const numeric = <Form initialValues={{ text: 0 }} onSubmit={() => {}}>{() => caption}</Form>
// @ts-expect-error 不能从回调补造字段
const unknownField = <Form initialValues={{ text: "" }} onSubmit={() => {}}>{draft => <FormItem field={draft.fields.enabled} label={title}><Switch /></FormItem>}</Form>
// @ts-expect-error 子项必须是草稿回调
const noDraft = <Form initialValues={{ text: "" }} onSubmit={() => {}}>{caption}</Form>
// @ts-expect-error 独立开关缺少 checked
const lonelyChange = <Switch accessibilityLabel={title} onChange={() => {}} />
// @ts-expect-error 文本控件不能绑定 checked
const checkedText = <Input value="" accessibilityLabel={title} onChange={() => {}} checked />
const defaults = { defaultValue: title }
// @ts-expect-error 展开不能提供第二个初值
const conflicting = <Input {...defaults} value={title} accessibilityLabel={title} onChange={() => {}} />
declare const rows: readonly { id: string, label: string, rank: number, optional?: string, nil: string | null }[]
${current === "web" ? `
import { Table, Tree } from "@nowui/web"
// @ts-expect-error 索引列表仅由 App 根导出
import { IndexList } from "@nowui/web"
// @ts-expect-error 索引段仅由 App 根导出
import { IndexSection } from "@nowui/web"
const table = <Table items={rows} rowKey="id" columns={[{ colKey: "label", title }, { colKey: "id", title: "ID" }]} />
// @ts-expect-error 列不能扩充行字段
const missingColumn = <Table items={rows} rowKey="id" columns={[{ colKey: "other", title }]} />
// @ts-expect-error 可空字段不能作为必有文本列
const nullableColumn = <Table items={rows} rowKey="id" columns={[{ colKey: "nil", title }]} />
// @ts-expect-error 行键沿用 List 的字符串约束
const numericKey = <Table items={rows} rowKey="rank" columns={[{ colKey: "label", title }]} />
// @ts-expect-error 至少声明一列
const noColumns = <Table items={rows} rowKey="id" columns={[]} />
type Branch = { id: string, label: string, nodes: readonly Branch[] }
declare const roots: readonly Branch[]
const tree = <Tree items={roots} rowKey="id" childrenKey="nodes" accessibilityLabel={title}>{row => {
  // @ts-expect-error 原行只读
  row.id = title
  return <Text>{row.label.toUpperCase()}</Text>
}}</Tree>
// @ts-expect-error 每行正文不能代替整棵树的名称
const unnamedTree = <Tree items={roots} rowKey="id" childrenKey="nodes">{row => <Text>{row.label}</Text>}</Tree>
// @ts-expect-error 必须提供字符串名称
const undefinedName = <Tree items={roots} rowKey="id" childrenKey="nodes" accessibilityLabel={undefined}>{row => caption}</Tree>
const leaf = { id: "a", nodes: [] }
const branches = [leaf, { id: "b", nodes: [{ id: "c", nodes: [] }] }]
const nestedTree = <Tree items={branches} rowKey="id" childrenKey="nodes" accessibilityLabel="层级">{row => <Text>{row.id}</Text>}</Tree>
// @ts-expect-error 第一行空分支不能掩盖后续子项缺键
const missingKey = <Tree items={[leaf, { id: "b", nodes: [{ nodes: [] }] }]} rowKey="id" childrenKey="nodes" accessibilityLabel={title}>{row => caption}</Tree>
// @ts-expect-error 子项行键不能混入数字
const mixedKeys = <Tree items={[leaf, { id: "b", nodes: [leaf, { id: 1, nodes: [] }] }]} rowKey="id" childrenKey="nodes" accessibilityLabel={title}>{row => caption}</Tree>
declare const unchecked: readonly { id: string, nodes: any[] }[]
// @ts-expect-error 不能由未约束的子项推断出同类行
const unknownChildren = <Tree items={unchecked} rowKey="id" childrenKey="nodes" accessibilityLabel={title}>{row => caption}</Tree>
// @ts-expect-error 文字字段不是子数组
const wrongBranch = <Tree items={roots} rowKey="id" childrenKey="label" accessibilityLabel={title}>{row => caption}</Tree>
// @ts-expect-error 行函数只接当前行
const withIndex = <Tree items={roots} rowKey="id" childrenKey="nodes" accessibilityLabel={title}>{(row, index?: number) => caption}</Tree>
` : `
// @ts-expect-error 表格仅由 Web 根导出
import { Table } from "@nowui/app"
// @ts-expect-error 树仅由 Web 根导出
import { Tree } from "@nowui/app"
import { IndexList, IndexSection } from "@nowui/app"
const sections = <IndexList>
  <IndexSection value="a" label="甲"><List items={rows} rowKey="id">{row => <Text>{row.label}</Text>}</List></IndexSection>
  <IndexSection value="b" label="乙"><List items={rows} rowKey="id">{row => <Text>{row.id}</Text>}</List></IndexSection>
</IndexList>
const sectionRows = <List items={rows} rowKey="id">{row => <Text>{row.label}</Text>}</List>
// @ts-expect-error 段值不能用位置序号代替
const numericSection = <IndexSection value={0} label={title}>{sectionRows}</IndexSection>
// @ts-expect-error 不能用段值代替可读标签
const unnamedSection = <IndexSection value="a">{sectionRows}</IndexSection>
// @ts-expect-error 每个索引段只接收一个直接子项
const multipleLists = <IndexSection value="a" label={title}>{sectionRows}{sectionRows}</IndexSection>
`}
const list = <List items={rows} rowKey="id">{row => {
  // @ts-expect-error 行只读
  row.id = title
  return <Text>{row.id.toUpperCase()}</Text>
}}</List>
// @ts-expect-error 排序序号不作字符串行键
const byRank = <List items={rows} rowKey="rank">{row => caption}</List>
// @ts-expect-error 可选字段无法保证每项存在
const byOptional = <List items={rows} rowKey="optional">{row => caption}</List>
// @ts-expect-error 行键不可为 null
const byNullable = <List items={rows} rowKey="nil">{row => caption}</List>
declare const mixedRows: readonly ({ id: string } | { id: number })[]
// @ts-expect-error 联合行的每个分支都须有字符串键
const byMixed = <List items={mixedRows} rowKey="id">{row => caption}</List>
declare const dynamic: readonly ({ id: string } | Record<string, string>)[]
// @ts-expect-error 任意字典不能证明具名键
const byDynamic = <List items={dynamic} rowKey="id">{row => caption}</List>
// @ts-expect-error 渲染函数必须接收行
const ignored = <List items={rows} rowKey="id">{() => caption}</List>
// @ts-expect-error 不提供第二个下标参数
const indexed = <List items={rows} rowKey="id">{(row, index?: number) => caption}</List>
// @ts-expect-error 行渲染返回本端元素
const plain = <List items={rows} rowKey="id">{row => row.id}</List>
const layers: readonly Element[] = [picture, caption]
const layout = <ScrollView>
  <Column>
    <PageSection><Row><Expanded>{content}</Expanded>{blocked}</Row></PageSection>
    <Wrap>{caption}{blocked}</Wrap>
    <Stack>{layers}</Stack>
    <Divider />
  </Column>
</ScrollView>
// @ts-expect-error 滚动区只能有一个内容根
const multiple = <ScrollView>{content}{blocked}</ScrollView>
// @ts-expect-error 弹性项不能省略内容
const empty = <Expanded />
// @ts-expect-error 分隔线不接收正文
const divider = <Divider>{content}</Divider>
// @ts-expect-error 不接收未声明的滚动参数
const axis = <ScrollView axis="horizontal">{content}</ScrollView>
// @ts-expect-error 布局不能夹带原始文字
const rawText = <Row>{content}text</Row>
const localState = page({
  setup() {
    const [n, setN] = useState(0)
    const [text, setText] = useState("")
    const [checked, setChecked] = useState(false)
    const [selected, setSelected] = useState<string | null>(null)
    function next() {
      setN(n + 1)
      setN(previous => previous + 1)
      setText(previous => previous.trim())
      setChecked(!checked)
      setSelected(selected === null ? text : null)
      // @ts-expect-error 状态不能退化为任意类型
      setN("1")
      // @ts-expect-error 前值类型由初始值决定
      setChecked((value: number) => value > 0)
      // @ts-expect-error 更新函数不能返回异步结果
      setText(async previous => previous)
      // @ts-expect-error 更新结果须与原类型一致
      setN(previous => previous.toString())
    }
    return { render: () => <Button onClick={next}>{text}</Button> }
  }
})
// @ts-expect-error 初始化需要实际值
useState()
// @ts-expect-error 不支持延迟初始化工厂
useState(() => 0)
// @ts-expect-error 即使当前传入非函数，联合中的函数仍会与前值更新混淆
useState<number | (() => number)>(0)
declare const maybeFunction: string | ((value: string) => void)
// @ts-expect-error 推导出的联合也不能含函数
useState(maybeFunction)
const setup = () => ({ render: () => content })
const view = page({ setup })
const lifecycle = page({
  setup() {
    return {
      async onLoad() {},
      onShow() {},
      async onHide() {},
      onDispose() {},
      render: () => content
    }
  }
})
// @ts-expect-error 生命周期回调不接平台参数
page({ setup: () => ({ ...setup(), onLoad: (event: string) => {} }) })
// @ts-expect-error 显式 undefined 不等于省略
page({ setup: () => ({ ...setup(), onShow: undefined }) })
// @ts-expect-error 不能以布尔值代替回调
page({ setup: () => ({ ...setup(), onHide: false }) })
// @ts-expect-error 生命周期不交付异步结果
page({ setup: () => ({ ...setup(), onDispose: async () => 1 }) })
const home = page({ route: { path: "/" }, setup })
const detail = page({
  route: { path: "/detail", params: { id: "string" } },
  setup({ id }) { return { render: () => <Text>{id.toUpperCase()}</Text> } }
})
const app = application({ initialRoute: home.route })
application({ initialRoute: home.route, theme: "#123abc" })
// @ts-expect-error 缺省品牌与显式 undefined 分开
application({ initialRoute: home.route, theme: undefined })
// @ts-expect-error 只接受品牌色，不能给入整套色表
application({ initialRoute: home.route, theme: { light: "#abcdef" } })
// @ts-expect-error 缺少颜色前缀
application({ initialRoute: home.route, theme: "abcdef" })
const ordinary: void = navigate(home.route)
navigate(detail.route, { id: "a" })
const choose = page({
  route: { path: "/choose", params: { group: "string" }, result: { id: "string" } },
  setup({ group }) {
    return { render: () => <Button onClick={() => finishRoute({ id: "a" })}>{group}</Button> }
  }
})
const answer = await navigate(choose.route, { group: "g" })
if (answer.outcome === "confirmed") {
  const selected: string = answer.value.id
  // @ts-expect-error 结果字段只读
  answer.value.id = "b"
} else {
  const reason: "cancelled" | "failed" = answer.outcome
  // @ts-expect-error 普通返回和打开失败不提供结果值
  answer.value
}
const pick = page({ route: { path: "/pick", result: { id: "string" } }, setup })
await navigate(pick.route)
// @ts-expect-error 即使无参，结果页也需要发起方
application({ initialRoute: pick.route })
// @ts-expect-error 登录入口不能等待结果
application({ initialRoute: home.route, loginRoute: pick.route })
// @ts-expect-error 结果声明必须指定字段
page({ route: { path: "/empty", result: {} }, setup })
// @ts-expect-error 结果字段必须是字符串
finishRoute({ id: 1 })
// @ts-expect-error 页面不可调用
home()
// @ts-expect-error 嵌入声明不是应用
const invalid: typeof app = view
// @ts-expect-error 应用不是页面
const another: typeof view = app
// @ts-expect-error 嵌入专用页无路由
navigate(view.route)
// @ts-expect-error 无参数只能省略 params
page({ route: { path: "/", params: {} }, setup })
declare const fields: Record<string, "string">
// @ts-expect-error 开放字典不能证明具体参数
page({ route: { path: "/", params: fields }, setup })
// @ts-expect-error 启动时缺少参数
application({ initialRoute: detail.route })
// @ts-expect-error 参数必须来自路由
navigate(detail.route, { id: 1 })
// @ts-expect-error 缺参
navigate(detail.route)
// @ts-expect-error 显式 undefined 不是缺项
const disabled = <Button disabled={undefined}>Next</Button>
// @ts-expect-error 进度仅接受布尔值
const invalidProgress = <Button loading="false">Next</Button>
// @ts-expect-error 进度缺项不能以显式 undefined 代替
const missingProgress = <Button loading={undefined}>Next</Button>
// @ts-expect-error 按钮不沿用输入框的只读属性
const readOnly = <Button readOnly>Next</Button>
// @ts-expect-error 正文不能嵌套激活目标
const nested = <Button><Button>Next</Button></Button>
// @ts-expect-error 调用结果不是事件处理器
const invoked = <Button onClick={navigate(home.route)}>Next</Button>
// @ts-expect-error 语义激活无平台事件
const event = <Button onClick={(e: string) => e}>Next</Button>
// @ts-expect-error 未选 DOM
const raw = <div />
// @ts-expect-error 插槽限制同端元素
const child = <Page>raw</Page>
// @ts-expect-error 跨端组件
const wrong = <ForeignText>text</ForeignText>
declare const foreign: ForeignElement
// @ts-expect-error 经变量传入也须拒绝
const mixed = <Page>{foreign}</Page>
// @ts-expect-error 换行布局中的每个元素都须来自本端
const mixedWrap = <Wrap>{caption}{foreign}</Wrap>
// @ts-expect-error 叠放的内容也须来自本端
const mixedStack = <Stack>{picture}{foreign}</Stack>
`)
    // 原页面无需 Core。选用时间或数值控件时由应用提供同一份值类型。
    install("core")
    check(`
import { useState } from "${sdk}"
import { DatePicker, TimePicker } from "${sdk}/time"
import { InputNumber } from "${sdk}/number"
import { InputNumber as ForeignNumber } from "@nowui/${other}/number"
import type { DateOnly, TimeOnly, Decimal } from "@nowui/core"
// @ts-expect-error 根入口不转导时间控件
import { DatePicker as RootPicker } from "${sdk}"
declare const day: DateOnly, time: TimeOnly, timeLabel: string
const [date, setDate] = useState(day)
const dateField = <DatePicker accessibilityLabel="开始日期" value={date} onChange={setDate} />
const timeField = <TimePicker accessibilityLabel={timeLabel} value={time} onChange={next => next.compare(time)} />
// @ts-expect-error 独立日期选择器需要名称
const unnamedDate = <DatePicker value={date} onChange={setDate} />
// @ts-expect-error 独立时间选择器需要名称
const unnamedTime = <TimePicker value={time} onChange={() => {}} />
// @ts-expect-error 日期不能交给时间控件
const wrongDomain = <TimePicker accessibilityLabel="开始时间" value={day} onChange={() => {}} />
// @ts-expect-error 时间变更不能写入日期
const wrongSetter = <TimePicker accessibilityLabel="开始时间" value={time} onChange={setDate} />
// @ts-expect-error 显示字符串不能充当原值
const formatted = <DatePicker accessibilityLabel="开始日期" value={day.toString()} onChange={setDate} />
// @ts-expect-error 受控值与变更回调要成对
const unbound = <DatePicker accessibilityLabel="开始日期" value={date} />

const [value, setValue] = useState<Decimal | null>(null)
const input = <InputNumber accessibilityLabel="数值" value={value} onChange={setValue} />
const empty = <InputNumber accessibilityLabel="数值" value={null} onChange={next => next?.toString()} disabled readOnly />
// @ts-expect-error 根入口不转导数值控件
import { InputNumber as RootNumber } from "${sdk}"
// @ts-expect-error 独立数值输入需要名称
const unnamed = <InputNumber value={value} onChange={setValue} />
// @ts-expect-error 回调必须处理清空
const narrow = <InputNumber accessibilityLabel="数值" value={value} onChange={(next: Decimal) => setValue(next)} />
// @ts-expect-error 不能用浮点数代替 Decimal
const approximate = <InputNumber accessibilityLabel="数值" value={0} onChange={setValue} />
// @ts-expect-error 数值输入没有无参绑定分支
const missing = <InputNumber />
// @ts-expect-error 必须使用本端控件
const foreign = <ForeignNumber accessibilityLabel="数值" value={value} onChange={setValue} />
`)
  } finally {
    dir.remove()
  }
})
