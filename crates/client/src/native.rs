//! 首批静态页块。引用编号由同一份已验证清单分配，0 保留。
//! 调用前必须核对端别、原构建、实际字节摘要及映射。静态验证不执行动作，单状态页实例另由 instance 挂载。
pub mod channel;
mod codec;
pub mod image;
pub use image::{Icon, Image, ImageAccess, ImageMember, ImageSize};
pub mod instance;
mod manifest;
pub mod update;
pub use codec::{encode, verify};
#[cfg(target_os = "macos")]
pub(crate) use manifest::read_navigation;
pub use manifest::{Admitted, Installation, Manifest, PageEntry, admit};
use serde::{Deserialize, Serialize};

pub const VERSION: u16 = 1;
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Target {
    #[serde(rename = "macOS")]
    MacOs,
    Windows,
    Linux,
    #[serde(rename = "iOS")]
    Ios,
    Android,
    #[serde(rename = "harmonyOS")]
    HarmonyOs,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Capabilities {
    pub content: bool,
    pub text: bool,
    pub button: bool,
    pub disabled: bool,
    pub loading: bool,
    pub navigate: bool,
    pub parameter: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub row: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub column: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub expanded: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub state: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub list: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub image: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub icon: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub input: bool,
    #[serde(
        default,
        rename = "indexList",
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub index_list: bool,
    #[serde(
        default,
        rename = "numberInput",
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub number_input: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub wrap: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub stack: bool,
    #[serde(
        default,
        rename = "switchInput",
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub switch_input: bool,
    #[serde(
        default,
        rename = "choiceInput",
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub choice_input: bool,
    #[serde(
        default,
        rename = "textForm",
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub text_form: bool,
    #[serde(
        default,
        rename = "switchForm",
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub switch_form: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub table: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub tree: bool,
    #[serde(
        default,
        rename = "pickerInput",
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub picker_input: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub dialog: bool,
    #[serde(
        default,
        rename = "routeResult",
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub route_result: bool,
}
#[derive(Debug)]
pub struct Page {
    pub page: u32,
    pub content: u32,
    pub body: Body,
}

/// 只在打开指定页面时生成。正文借用已核原件，固定列表的键与正文按行借用。
pub enum View<'a> {
    Texts(Vec<Label<'a>>),
    List(List<&'a str>),
    Table(Table<Label<'a>, &'a str>),
    Tree(Tree<&'a str>),
    IndexList(IndexList<&'a str>),
    Image(Box<Image<&'a str>>),
    Stack {
        reference: u32,
        image: Box<Image<&'a str>>,
        text: Label<'a>,
    },
    Icon(Box<Icon<&'a str>>),
    State(State<Label<'a>>),
    RouteWait(RouteWait<Label<'a>>),
    RouteFinish(RouteFinish<Label<'a>>),
    Dialog(Dialog<Label<'a>>),
    Input(Input<Label<'a>>),
    TextForm(TextForm<Label<'a>>),
    SwitchForm(SwitchForm<Label<'a>>),
    NumberInput(NumberInput<Label<'a>>),
    PickerInput(PickerInput<Label<'a>>),
    SwitchInput(SwitchInput<Label<'a>>),
    ChoiceInput(ChoiceInput<Label<'a>, &'a str>),
    Layout(Layout<Label<'a>>),
    Button {
        label: Label<'a>,
        disabled: bool,
        loading: bool,
        navigation: u32,
        target: u32,
        argument: u32,
        name: &'a str,
        value: &'a str,
    },
    Parameter {
        reference: u32,
        parameter: u32,
        name: &'a str,
    },
}

pub struct Label<'a> {
    pub reference: u32,
    pub value: &'a str,
}
#[derive(Debug)]
pub enum Body {
    Texts(Vec<Text>),
    List(List<String>),
    Table(Table),
    Tree(Tree),
    IndexList(IndexList<String>),
    Image(Box<Image>),
    /// 根内容只含固定框装饰图和上层静态正文，顺序也用于还原原引用。
    Stack {
        reference: u32,
        image: Box<Image>,
        text: Text,
    },
    Icon(Box<Icon>),
    State(State),
    RouteWait(RouteWait),
    RouteFinish(RouteFinish),
    Dialog(Dialog),
    Input(Input),
    TextForm(TextForm),
    SwitchForm(SwitchForm),
    NumberInput(NumberInput),
    PickerInput(PickerInput),
    SwitchInput(SwitchInput),
    ChoiceInput(ChoiceInput),
    Layout(Layout),
    Button(Button),
    Parameter {
        reference: u32,
        parameter: u32,
        name: String,
    },
}
/// 固定只读列表。按原序交给受信宿主，控件只显示正文。
#[derive(Debug)]
pub struct List<S = String> {
    pub reference: u32,
    pub rows: Vec<ListRow<S>>,
}

/// 引用定位该行的原键和正文。键只在本列表中比较，不代表实体或安装代次。
#[derive(Debug)]
pub struct ListRow<S = String> {
    pub reference: u32,
    pub key: S,
    pub text: S,
}

/// 固定只读表格。表头和每行单元格都按列声明顺序排列，同文仍有各自的引用。
#[derive(Debug)]
pub struct Table<T = Text, S = String> {
    pub reference: u32,
    pub columns: Vec<T>,
    pub rows: Vec<TableRow<T, S>>,
}

/// 键只定位原行。展示内容只取 cells，显式选中的键列也在其中。
#[derive(Debug)]
pub struct TableRow<T = Text, S = String> {
    pub reference: u32,
    pub key: S,
    pub cells: Vec<T>,
}

/// 固定树。label 命名整棵树，nodes 保留原数组的前序，包含折叠的后代。
#[derive(Debug)]
pub struct Tree<S = String> {
    pub reference: u32,
    pub label: S,
    pub nodes: Vec<TreeNode<S>>,
}

/// 根的层级为 1。原键只标识树内节点，控件显示 text。
#[derive(Debug)]
pub struct TreeNode<S = String> {
    pub reference: u32,
    pub level: u8,
    pub key: S,
    pub text: S,
}

/// 同一滚动区的固定分段。段值在本索引内唯一，标题可重复。
#[derive(Debug)]
pub struct IndexList<S = String> {
    pub reference: u32,
    pub sections: Vec<IndexSection<S>>,
}

/// 空段仍保留标题和直属列表。行键只在该列表内比较。
#[derive(Debug)]
pub struct IndexSection<S = String> {
    pub reference: u32,
    pub value: S,
    pub label: S,
    pub list: List<S>,
}

/// 单个页内状态的静态绑定。只描述一处读取和一次点击赋常量，不持有实例值。
#[derive(Debug)]
pub struct State<T = Text> {
    pub state: u32,
    pub initial: T,
    pub read: u32,
    pub button: u32,
    pub label: T,
    pub event: u32,
    pub update: u32,
    pub value: T,
}

/// 入口只声明等待和 confirmed 分支。value 是打开目标的实参，不能当成返回值。
#[derive(Debug)]
pub struct RouteWait<T = Text> {
    pub state: u32,
    pub initial: T,
    pub button: u32,
    pub label: T,
    pub event: u32,
    pub wait: u32,
    pub navigation: u32,
    pub target: u32,
    pub argument: T,
    pub value: T,
    pub confirmed: u32,
    pub result_read: T,
    pub update: u32,
    pub read: u32,
}

/// 目标按钮读取参数作标题。结果字段声明、交付实参和实际值分别保留来源。
#[derive(Debug)]
pub struct RouteFinish<T = Text> {
    pub parameter: T,
    pub result_field: T,
    pub button: u32,
    pub read: u32,
    pub event: u32,
    pub finish: u32,
    pub argument: T,
    pub value: T,
}

/// 单页受控弹窗。展示与结果是两个不同的状态，确认写入结果再关闭，取消只关闭。
#[derive(Debug)]
pub struct Dialog<T = Text> {
    pub open: u32,
    pub open_initial: Flag,
    pub result: u32,
    pub initial: T,
    pub button: u32,
    pub caption: T,
    pub event: u32,
    pub show: u32,
    pub show_value: Flag,
    pub read: u32,
    pub panel: u32,
    pub open_read: u32,
    pub title: T,
    pub body: T,
    pub confirm: u32,
    pub update: u32,
    pub value: T,
    pub finish: u32,
    pub finish_value: Flag,
    pub cancel: u32,
    pub dismiss: u32,
    pub dismiss_value: Flag,
}

/// 输入框与回显正文读取同一空初值状态。处理器将原参数直接交给 setter。
/// 这里只保留静态原件和来源引用，编辑内容、组合态和选区归当前实例。
#[derive(Debug)]
pub struct Input<T = Text> {
    pub state: u32,
    pub initial: T,
    pub input: u32,
    pub read: u32,
    pub label: T,
    pub event: u32,
    pub parameter: u32,
    pub update: u32,
    pub argument: u32,
    pub echo: u32,
}

/// 单行表单。initial 是外层正文初值，value 是独立草稿初值。
/// 提交只读取 name 对应的成员，回车和可选按钮共用 event。
#[derive(Debug)]
pub struct TextForm<T = Text> {
    pub state: u32,
    pub initial: T,
    pub form: u32,
    pub name: T,
    pub value: T,
    pub event: u32,
    pub parameter: u32,
    pub update: u32,
    pub receiver: u32,
    pub argument: u32,
    pub item: u32,
    pub field: u32,
    pub label: T,
    pub input: u32,
    pub submitter: Option<FormSubmitter<T>>,
    pub echo: u32,
}

/// 单开关表单。外部正文和布尔草稿独立，提交后才按原布尔值选取正文。
#[derive(Debug)]
pub struct SwitchForm<T = Text> {
    pub state: u32,
    pub initial: T,
    pub form: u32,
    pub name: T,
    pub value: Flag,
    pub event: u32,
    pub parameter: u32,
    pub update: u32,
    pub receiver: u32,
    pub argument: u32,
    pub when_true: T,
    pub when_false: T,
    pub item: u32,
    pub field: u32,
    pub label: T,
    pub input: u32,
    pub submitter: FormSubmitter<T>,
    pub echo: u32,
}

/// 仅显式 Column 和提交按钮有这四处来源。kind 指向固定的 submit 类型值。
#[derive(Debug)]
pub struct FormSubmitter<T = Text> {
    pub column: u32,
    pub button: u32,
    pub kind: u32,
    pub text: T,
}

/// 独立数值输入。initial 只引用 null，event 直接引用本次状态的 setter。
#[derive(Debug)]
pub struct NumberInput<T = Text> {
    pub state: u32,
    pub initial: u32,
    pub input: u32,
    pub read: u32,
    pub label: T,
    pub event: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PickerType {
    DateOnly,
    TimeOnly,
}

/// 独立选择器。初值是该域的规范原文，名称保留声明原文，两者按次计费。
#[derive(Debug)]
pub struct PickerInput<T = Text> {
    pub state: u32,
    pub initial: T,
    pub kind: PickerType,
    pub input: u32,
    pub read: u32,
    pub label: T,
    pub event: u32,
}

/// 独立开关。read 是 checked 读取，event 是直接绑定的同一状态 setter。
/// 未声明 disabled 时没有对应引用，显式 false 仍保留来源。
#[derive(Debug)]
pub struct SwitchInput<T = Text> {
    pub state: u32,
    pub initial: Flag,
    pub input: u32,
    pub read: u32,
    pub label: T,
    pub event: u32,
    pub disabled: Option<Flag>,
}

/// 单选取一个候选键，多选保留初值原序，空数组表示已知未选。
/// initial 定位完整初值表达式。每个选项的引用定位原项，身份取原键。
#[derive(Debug)]
pub struct ChoiceInput<T = Text, S = String> {
    pub state: u32,
    pub initial: u32,
    pub selected: Vec<S>,
    pub input: u32,
    pub kind: ChoiceKind,
    pub read: u32,
    pub label: T,
    pub event: u32,
    pub disabled: Option<Flag>,
    pub options: Vec<ChoiceOption<S>>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ChoiceKind {
    Radio,
    Checkbox,
}

#[derive(Debug)]
pub struct ChoiceOption<S = String> {
    pub reference: u32,
    pub key: S,
    pub label: S,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Flag {
    pub reference: u32,
    pub value: bool,
}

/// 编译时持有正文，打开时借用局部字符串表。两处共用同一种树结构。
#[derive(Debug)]
pub enum Layout<T = Text> {
    Row(Container<T>),
    Column(Container<T>),
    /// 仅作页面根布局，直接子项均为静态正文。
    Wrap(Container<T>),
    Expanded(Container<T>),
    Text(T),
}

#[derive(Debug)]
pub struct Container<T = Text> {
    pub reference: u32,
    pub children: Vec<Layout<T>>,
}
#[derive(Debug)]
pub struct Text {
    pub reference: u32,
    pub value: String,
}
#[derive(Debug)]
pub struct Button {
    pub reference: u32,
    pub value: String,
    pub options: Vec<Setting>,
    pub disabled: bool,
    pub loading: bool,
    pub navigation: u32,
    pub target: u32,
    pub argument: u32,
    pub name: String,
    pub argument_value: String,
}
#[derive(Clone, Copy, Debug)]
pub struct Setting {
    pub reference: u32,
    pub property: Property,
    pub value: bool,
}
#[derive(Clone, Copy, Debug)]
pub enum Property {
    Disabled,
    Loading,
}

/// 每页按页、根内容、正文次序的独立清单。导航目标是交叉引用，不再占一个来源。
pub struct Block<'a> {
    pub bytes: &'a [u8],
    pub references: &'a [u32],
}
pub struct Host {
    pub target: Target,
    pub capabilities: Capabilities,
    pub limits: Limits,
}
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    pub page_bytes: usize,
    pub total_bytes: usize,
    pub strings: usize,
    pub text_bytes: usize,
    pub nodes: usize,
    pub depth: usize,
    pub scratch_bytes: usize,
}
pub const MAX: Limits = Limits {
    page_bytes: 65536,
    total_bytes: 131072,
    strings: 256,
    text_bytes: 49152,
    nodes: 512,
    depth: 16,
    scratch_bytes: 8192,
};
#[derive(Debug, PartialEq, Eq)]
pub enum Reason {
    Manifest,
    Installation,
    /// 受信来源当前状态未知，回退时也不得据此跳过。
    Unavailable,
    Digest,
    Version,
    Target,
    Size,
    Budget,
    Encoding,
    Instruction,
    Capability,
    Reference,
    Navigation,
    Options,
}
#[derive(Debug, PartialEq, Eq)]
pub struct Failure {
    pub reason: Reason,
    pub page: usize,
    pub reference: Option<u32>,
}
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Verified {
    pub required: Capabilities,
    pub pages: usize,
    pub bytes: usize,
    pub nodes: usize,
    pub depth: usize,
    pub scratch_bytes: usize,
}

#[cfg(test)]
mod tests;
