//! Web 文档和 App 导航有各自的入口。共用来源、主题和静态正文，不含平台句柄。
mod image;
mod show;
use crate::{Package, SourceSpan};
pub use image::*;
use serde::{Deserialize, Serialize};
pub use show::*;

#[derive(Debug, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Plan {
    WebDocument {
        build_id: String,
        origin: Origin,
        document: Document,
        #[serde(skip_serializing_if = "Option::is_none")]
        destination: Option<Box<Document>>,
    },
    AppNavigation {
        build_id: String,
        origin: Origin,
        root: Screen,
        /// 仅声明可压入的目标。实际栈由每个窗口自己维护。
        #[serde(skip_serializing_if = "Option::is_none")]
        push_target: Option<Box<Screen>>,
    },
}

impl Plan {
    /// 与 API 计划相同，计算时只清空 buildId。端别也参与摘要。
    pub fn compute_build_id(&mut self) -> Result<String, String> {
        let saved = std::mem::take(self.build_id());
        let result = crate::digest(self);
        *self.build_id() = saved;
        result
    }

    fn build_id(&mut self) -> &mut String {
        match self {
            Self::WebDocument { build_id, .. } | Self::AppNavigation { build_id, .. } => build_id,
        }
    }

    pub fn seal(&mut self) -> Result<(), String> {
        *self.build_id() = self.compute_build_id()?;
        Ok(())
    }

    pub fn verify_build_id(&mut self) -> Result<(), String> {
        if self.compute_build_id()? != *self.build_id() {
            return Err("客户端产物与 buildId 不匹配".into());
        }
        Ok(())
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Origin {
    pub compiler_version: String,
    /// 同次前端交付的原件摘要，与编辑会话的草稿修订分开。
    pub revision: String,
    pub sources: Vec<Source>,
    pub application: Package,
    pub entry: SourceSpan,
    pub sdk: Sdk,
    pub theme: Theme,
    pub initial_route: InitialRoute,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Source {
    pub file: String,
    /// 按 UTF-8 计算摘要，按 UTF-16 码元记录长度。
    pub sha256: String,
    pub length: u32,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Sdk {
    pub name: String,
    pub version: String,
    pub abi: String,
    pub declaration: String,
    pub references: Vec<Reference>,
    pub jsx_import_source: String,
    pub jsx_runtime: String,
    pub jsx_declaration: String,
    pub jsx_files: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Reference {
    pub consumer_id: String,
    pub span: SourceSpan,
    pub reexport: bool,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Theme {
    pub algorithm: String,
    pub source: String,
    pub brand: String,
    pub digest: String,
    /// 采用 SDK 默认品牌色时没有显式输入位置。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub span: Option<SourceSpan>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct InitialRoute {
    pub name: String,
    pub span: SourceSpan,
    pub declaration: SourceSpan,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Document {
    pub address: String,
    pub page: PageSite,
    pub body: Content,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Screen {
    pub route: String,
    pub page: PageSite,
    pub content: Content,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PageSite {
    pub declaration: SourceSpan,
    pub span: SourceSpan,
    pub setup_span: SourceSpan,
    pub render_span: SourceSpan,
    pub path_span: SourceSpan,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parameter: Option<Parameter>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::protection::present"
    )]
    pub result: Option<Box<RouteResult>>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Content {
    pub span: SourceSpan,
    pub tag_span: SourceSpan,
    pub import_span: SourceSpan,
    pub texts: Vec<Text>,
    /// 单一行列布局与直接文本、按钮、参数读取互斥。
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::protection::present"
    )]
    pub layout: Option<Box<Layout>>,
    /// 单页固定列表。原键仅用于定位行，不是展示投影。
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::protection::present"
    )]
    pub list: Option<Box<StaticList>>,
    /// App 固定索引段。每段保留独立的行键和正文来源。
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::protection::present"
    )]
    pub index_list: Option<Box<StaticIndexList>>,
    /// Web 固定表格保留原行身份和列选择，单元格按声明的列序排列。
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::protection::present"
    )]
    pub table: Option<Box<StaticTable>>,
    /// Web 固定树按所选子数组前序记录各项，不复制祖先路径。
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::protection::present"
    )]
    pub tree: Option<Box<StaticTree>>,
    /// 单状态页保留初始化、正文读取和唯一的更新方式。
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::protection::present"
    )]
    pub state: Option<Box<StringState>>,
    /// 直接受控的单个弹窗。展示和结果分别绑定本页的两个状态。
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::protection::present"
    )]
    pub dialog: Option<Box<Dialog>>,
    /// 独立的 Decimal | null 状态，初值为 null，直接把 setter 交给控件。
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::protection::present"
    )]
    pub number_input: Option<Box<NumberInput>>,
    /// 独立时间选择器。原解析调用及规范结果只在同一时间域内使用。
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::protection::present"
    )]
    pub picker_input: Option<Box<PickerInput>>,
    /// 独立布尔状态。表单草稿中的开关不走这个分支。
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::protection::present"
    )]
    pub switch_input: Option<Box<SwitchInput>>,
    /// 独立选择组。候选和初值各按源码顺序保存，按键关联。
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::protection::present"
    )]
    pub choice_input: Option<Box<ChoiceInput>>,
    /// 初始页 onShow 的读取与回填。保留静态来源，不表示已授权或已经执行。
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::protection::present"
    )]
    pub show: Option<Box<Show>>,
    /// 首显整页回填，原行只在本次读取成功后出现。
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::protection::present"
    )]
    pub show_list: Option<Box<ShowList>>,
    /// 按源码顺序叠放一幅装饰图和一份正文。目标另核原件许可及实际承载面。
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::protection::present"
    )]
    pub stack: Option<Box<StaticStack>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::protection::present"
    )]
    pub image: Option<Box<StaticImage>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::protection::present"
    )]
    pub icon: Option<Box<StaticIcon>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub button: Option<Box<Button>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reference: Option<Box<TextReference>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::protection::present"
    )]
    pub finish: Option<Box<FinishButton>>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StaticIndexList {
    pub span: SourceSpan,
    pub tag_span: SourceSpan,
    pub import_span: SourceSpan,
    pub sections: Vec<IndexSection>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IndexSection {
    pub span: SourceSpan,
    pub tag_span: SourceSpan,
    pub import_span: SourceSpan,
    pub value: String,
    pub value_span: SourceSpan,
    pub label: String,
    pub label_span: SourceSpan,
    /// 仅固定空段保留数组显式类型的位置。标题仍归本段。
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::protection::present"
    )]
    pub empty_type_span: Option<SourceSpan>,
    pub list: StaticList,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StaticList {
    pub span: SourceSpan,
    pub tag_span: SourceSpan,
    pub import_span: SourceSpan,
    pub items_span: SourceSpan,
    /// 常量标识符或直接数组。直接数组的声明、使用与数组三处相同。
    pub source_span: SourceSpan,
    pub array_span: SourceSpan,
    pub row_key: String,
    pub key_span: SourceSpan,
    pub callback_span: SourceSpan,
    pub row_span: SourceSpan,
    pub text_field: String,
    /// 固定集合列出原行。首显查询和有显式类型依据的空索引段省略此项。
    #[serde(
        default,
        skip_serializing_if = "Vec::is_empty",
        deserialize_with = "fixed_rows"
    )]
    pub rows: Vec<ListRow>,
    pub text: TextReference,
}

fn fixed_rows<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Vec<ListRow>, D::Error> {
    let rows = Vec::deserialize(d)?;
    if rows.is_empty() {
        return Err(serde::de::Error::custom("固定列表需要原行"));
    }
    Ok(rows)
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ListRow {
    pub span: SourceSpan,
    pub key: String,
    pub key_field_span: SourceSpan,
    pub key_span: SourceSpan,
    pub text: String,
    pub text_field_span: SourceSpan,
    pub text_span: SourceSpan,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StaticTree {
    pub span: SourceSpan,
    pub tag_span: SourceSpan,
    pub import_span: SourceSpan,
    pub items_span: SourceSpan,
    pub source_span: SourceSpan,
    pub array_span: SourceSpan,
    pub row_key: String,
    pub key_span: SourceSpan,
    pub children_key: String,
    pub children_key_span: SourceSpan,
    pub label: String,
    pub label_span: SourceSpan,
    pub callback_span: SourceSpan,
    pub row_span: SourceSpan,
    pub text_field: String,
    pub nodes: Vec<TreeNode>,
    pub text: TextReference,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TreeNode {
    pub span: SourceSpan,
    pub key_field_span: SourceSpan,
    pub key_span: SourceSpan,
    pub children_field_span: SourceSpan,
    pub children_span: SourceSpan,
    /// 仅根项省略。此处指向直接父项的键值原位，不依赖行号。
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::protection::present"
    )]
    pub parent_key_span: Option<SourceSpan>,
    pub key: String,
    pub text: String,
    pub text_field_span: SourceSpan,
    pub text_span: SourceSpan,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StaticTable {
    pub span: SourceSpan,
    pub tag_span: SourceSpan,
    pub import_span: SourceSpan,
    pub items_span: SourceSpan,
    pub source_span: SourceSpan,
    pub array_span: SourceSpan,
    pub row_key: String,
    pub key_span: SourceSpan,
    pub columns_span: SourceSpan,
    pub columns: Vec<TableColumn>,
    pub rows: Vec<TableRow>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TableColumn {
    pub span: SourceSpan,
    pub col_key: String,
    pub col_key_span: SourceSpan,
    pub title: String,
    pub title_span: SourceSpan,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TableRow {
    pub span: SourceSpan,
    pub key: String,
    pub key_field_span: SourceSpan,
    pub key_span: SourceSpan,
    pub cells: Vec<TableCell>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TableCell {
    pub field: String,
    pub field_span: SourceSpan,
    pub text: String,
    pub text_span: SourceSpan,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Layout {
    Row(Container),
    Column(Container),
    Wrap(Container),
    Expanded(Container),
    Text(Text),
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Container {
    pub span: SourceSpan,
    pub tag_span: SourceSpan,
    pub import_span: SourceSpan,
    pub children: Vec<Layout>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StaticStack {
    pub span: SourceSpan,
    pub tag_span: SourceSpan,
    pub import_span: SourceSpan,
    pub image: StaticImage,
    pub text: Text,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Text {
    pub span: SourceSpan,
    pub tag_span: SourceSpan,
    pub import_span: SourceSpan,
    pub value: String,
    pub value_span: SourceSpan,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Button {
    pub span: SourceSpan,
    pub tag_span: SourceSpan,
    pub import_span: SourceSpan,
    pub value: String,
    pub value_span: SourceSpan,
    pub click_span: SourceSpan,
    pub handler_span: SourceSpan,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub named: Option<Box<NamedAction>>,
    pub navigation: Navigation,
}

/// setup 创建选项与动作，render 再按源码顺序展开和覆盖属性。
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NamedAction {
    pub attributes: Vec<Attribute>,
    pub options_span: SourceSpan,
    pub initializer_span: SourceSpan,
    pub action_span: SourceSpan,
    pub action_name_span: SourceSpan,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Attribute {
    Spread {
        span: SourceSpan,
        value_span: SourceSpan,
        dynamic: bool,
        properties: Vec<Attribute>,
    },
    Property(Property),
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Property {
    pub name: String,
    pub span: SourceSpan,
    pub name_span: SourceSpan,
    pub value_span: SourceSpan,
    pub value: AttributeValue,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub overridden_by: Option<SourceSpan>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(untagged)]
pub enum AttributeValue {
    Boolean(bool),
    Binding(Binding),
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Binding {
    Dynamic,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Navigation {
    pub span: SourceSpan,
    pub route_span: SourceSpan,
    pub import_span: SourceSpan,
    pub target_import_span: SourceSpan,
    pub parameter: Argument,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Argument {
    pub name: String,
    pub span: SourceSpan,
    pub value: String,
    pub value_span: SourceSpan,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Parameter {
    pub name: String,
    pub span: SourceSpan,
    pub binding_span: SourceSpan,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub destructure_span: Option<SourceSpan>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RouteResult {
    pub name: String,
    pub span: SourceSpan,
    pub name_span: SourceSpan,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::protection::present"
    )]
    pub raw_name: Option<String>,
}

/// 只有本次确认才能将声明的结果写回原状态。计划不含运行期窗口、条目或等待票。
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RouteAction {
    pub action_span: SourceSpan,
    pub action_name_span: SourceSpan,
    pub binding_span: SourceSpan,
    pub await_span: SourceSpan,
    pub guard_span: SourceSpan,
    pub guard_receiver_span: SourceSpan,
    pub outcome_span: SourceSpan,
    pub confirmed_span: SourceSpan,
    pub field_span: SourceSpan,
    pub update: MemberUpdate,
    pub button: Button,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FinishButton {
    pub span: SourceSpan,
    pub tag_span: SourceSpan,
    pub import_span: SourceSpan,
    pub click_span: SourceSpan,
    pub handler_span: SourceSpan,
    pub action_span: SourceSpan,
    pub action_name_span: SourceSpan,
    pub call: FinishCall,
    pub label: RouteLabel,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FinishCall {
    pub span: SourceSpan,
    pub import_span: SourceSpan,
    pub argument: Argument,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RouteLabel {
    pub expression_span: SourceSpan,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::protection::present"
    )]
    pub receiver_span: Option<SourceSpan>,
    pub field_span: SourceSpan,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TextReference {
    pub span: SourceSpan,
    pub tag_span: SourceSpan,
    pub import_span: SourceSpan,
    pub expression_span: SourceSpan,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub receiver_span: Option<SourceSpan>,
    pub field_span: SourceSpan,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StringState {
    pub span: SourceSpan,
    pub import_span: SourceSpan,
    pub initial: String,
    pub initial_span: SourceSpan,
    pub binding_span: SourceSpan,
    pub setter_span: SourceSpan,
    pub text: StateText,
    /// button、input、form、route_action 恰选一项。只保存源码中的初值，不保存用户输入。
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::protection::present"
    )]
    pub button: Option<Box<StateButton>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::protection::present"
    )]
    pub input: Option<Box<StateInput>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::protection::present"
    )]
    pub form: Option<Box<StateForm>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::protection::present"
    )]
    pub route_action: Option<Box<RouteAction>>,
}

/// 只有提交快照能更新外层正文。布尔字段从两份静态正文中选一份。
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StateForm {
    pub span: SourceSpan,
    pub tag_span: SourceSpan,
    pub import_span: SourceSpan,
    pub initial_span: SourceSpan,
    pub name: String,
    pub name_span: SourceSpan,
    pub initial: FormInitial,
    pub value_span: SourceSpan,
    pub submit_span: SourceSpan,
    pub parameter_span: SourceSpan,
    pub update: MemberUpdate,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::protection::present"
    )]
    pub branches: Option<Box<FormBranches>>,
    pub callback_span: SourceSpan,
    pub draft_span: SourceSpan,
    pub item: FormItem,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::protection::present"
    )]
    pub submitter: Option<Box<FormSubmitter>>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(untagged)]
pub enum FormInitial {
    Text(String),
    Boolean(bool),
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FormBranches {
    pub when_true: FormBranch,
    pub when_false: FormBranch,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FormBranch {
    pub value: String,
    pub value_span: SourceSpan,
}

/// 只借用同一个字段的完整组合。开关没有文本框的隐式提交入口。
pub enum FormEditor<'a> {
    Input(&'a FormInput, &'a str),
    Switch(&'a FormInput, bool, &'a FormBranches),
}

impl StateForm {
    pub fn editor(&self) -> Option<FormEditor<'_>> {
        match (
            &self.initial,
            self.item.input.as_deref(),
            self.item.switch.as_deref(),
            self.branches.as_deref(),
        ) {
            (FormInitial::Text(value), Some(input), None, None) => {
                Some(FormEditor::Input(input, value))
            }
            (FormInitial::Boolean(value), None, Some(control), Some(branches))
                if self.submitter.is_some() =>
            {
                Some(FormEditor::Switch(control, *value, branches))
            }
            _ => None,
        }
    }
}

/// 显式按钮与字段项同属本次草稿的 Column，提交仍只走表单的 onSubmit。
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FormSubmitter {
    pub column: FormColumn,
    pub button: SubmitButton,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FormColumn {
    pub span: SourceSpan,
    pub tag_span: SourceSpan,
    pub import_span: SourceSpan,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SubmitButton {
    pub span: SourceSpan,
    pub tag_span: SourceSpan,
    pub import_span: SourceSpan,
    pub type_span: SourceSpan,
    pub value: String,
    pub value_span: SourceSpan,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FormItem {
    pub span: SourceSpan,
    pub tag_span: SourceSpan,
    pub import_span: SourceSpan,
    pub field_span: SourceSpan,
    pub receiver_span: SourceSpan,
    pub member_span: SourceSpan,
    pub label: String,
    pub label_span: SourceSpan,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::protection::present"
    )]
    pub input: Option<Box<FormInput>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::protection::present"
    )]
    pub switch: Option<Box<FormInput>>,
}

/// 唯一主编辑器只取字段项的值与名称。
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FormInput {
    pub span: SourceSpan,
    pub tag_span: SourceSpan,
    pub import_span: SourceSpan,
}

/// 实参起始处直接读取接收者的成员。布尔表单的实参还包括两支正文。
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemberUpdate {
    pub span: SourceSpan,
    pub setter_span: SourceSpan,
    pub argument_span: SourceSpan,
    pub receiver_span: SourceSpan,
    pub member_span: SourceSpan,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NumberInput {
    pub span: SourceSpan,
    pub import_span: SourceSpan,
    pub initial_span: SourceSpan,
    pub binding_span: SourceSpan,
    pub setter_span: SourceSpan,
    pub type_span: SourceSpan,
    pub decimal_span: SourceSpan,
    pub core_span: SourceSpan,
    /// 同次核验过的 Core 声明与实现清单摘要。
    pub core_digest: String,
    pub input: NumberField,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DirectInput {
    pub span: SourceSpan,
    pub tag_span: SourceSpan,
    pub import_span: SourceSpan,
    pub label: String,
    pub label_span: SourceSpan,
    pub value_span: SourceSpan,
    pub read_span: SourceSpan,
    pub change_span: SourceSpan,
    pub handler_span: SourceSpan,
}

pub type NumberField = DirectInput;

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PickerInput {
    pub span: SourceSpan,
    pub import_span: SourceSpan,
    pub initial: String,
    pub initial_span: SourceSpan,
    pub binding_span: SourceSpan,
    pub setter_span: SourceSpan,
    pub core_digest: String,
    pub parse: PickerParse,
    pub input: DirectInput,
}

#[derive(Debug, Serialize, Deserialize)]
pub enum PickerType {
    DateOnly,
    TimeOnly,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PickerParse {
    pub name: PickerType,
    pub via: [PickerImport; 1],
    pub span: SourceSpan,
    pub receiver_span: SourceSpan,
    pub method_span: SourceSpan,
    pub literal: String,
    pub literal_span: SourceSpan,
    pub result_span: SourceSpan,
    pub guard_span: SourceSpan,
    pub guard_receiver_span: SourceSpan,
    pub initial_receiver_span: SourceSpan,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PickerImport {
    pub span: SourceSpan,
    pub reexport: bool,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::protection::present"
    )]
    pub original_span: Option<SourceSpan>,
    pub module_span: SourceSpan,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SwitchInput {
    pub span: SourceSpan,
    pub import_span: SourceSpan,
    pub initial: bool,
    pub initial_span: SourceSpan,
    pub binding_span: SourceSpan,
    pub setter_span: SourceSpan,
    pub input: SwitchField,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SwitchField {
    pub span: SourceSpan,
    pub tag_span: SourceSpan,
    pub import_span: SourceSpan,
    pub label: String,
    pub label_span: SourceSpan,
    pub checked_span: SourceSpan,
    pub read_span: SourceSpan,
    pub change_span: SourceSpan,
    pub handler_span: SourceSpan,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::protection::present"
    )]
    pub disabled: Option<SwitchDisabled>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SwitchDisabled {
    pub value: bool,
    pub span: SourceSpan,
    /// 简写时指向 disabled 本身。
    pub value_span: SourceSpan,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChoiceInput {
    pub span: SourceSpan,
    pub import_span: SourceSpan,
    pub binding_span: SourceSpan,
    pub setter_span: SourceSpan,
    pub initial_span: SourceSpan,
    /// 单选保留唯一原值，多选保留每个原项，空数组表示已知未选。
    pub initial: Vec<ChoiceKey>,
    pub input: ChoiceGroup,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChoiceKey {
    pub key: String,
    pub span: SourceSpan,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ChoiceKind {
    Radio,
    Checkbox,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChoiceGroup {
    pub span: SourceSpan,
    pub tag_span: SourceSpan,
    pub import_span: SourceSpan,
    pub kind: ChoiceKind,
    pub label: String,
    pub label_span: SourceSpan,
    pub value_span: SourceSpan,
    pub read_span: SourceSpan,
    pub change_span: SourceSpan,
    pub handler_span: SourceSpan,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::protection::present"
    )]
    pub disabled: Option<SwitchDisabled>,
    /// options 的右值。具名时另存声明标识符，内联时与 array_span 相同。
    pub options_span: SourceSpan,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::protection::present"
    )]
    pub options_binding_span: Option<SourceSpan>,
    pub array_span: SourceSpan,
    pub options: Vec<ChoiceOption>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChoiceOption {
    pub span: SourceSpan,
    pub key: String,
    pub key_span: SourceSpan,
    pub label: String,
    pub label_span: SourceSpan,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StateInput {
    pub span: SourceSpan,
    pub tag_span: SourceSpan,
    pub import_span: SourceSpan,
    pub label: String,
    pub label_span: SourceSpan,
    pub value_span: SourceSpan,
    pub read_span: SourceSpan,
    pub change_span: SourceSpan,
    pub handler_span: SourceSpan,
    pub parameter_span: SourceSpan,
    pub update: InputUpdate,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InputUpdate {
    pub span: SourceSpan,
    pub setter_span: SourceSpan,
    pub argument_span: SourceSpan,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StateText {
    pub span: SourceSpan,
    pub tag_span: SourceSpan,
    pub import_span: SourceSpan,
    pub expression_span: SourceSpan,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StateButton<T = String> {
    pub span: SourceSpan,
    pub tag_span: SourceSpan,
    pub import_span: SourceSpan,
    pub value: String,
    pub value_span: SourceSpan,
    pub click_span: SourceSpan,
    pub handler_span: SourceSpan,
    pub update: StateUpdate<T>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StateUpdate<T = String> {
    pub span: SourceSpan,
    pub setter_span: SourceSpan,
    pub value: T,
    pub value_span: SourceSpan,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Dialog {
    pub open: DialogState<bool>,
    pub result: DialogState<String>,
    pub button: StateButton<bool>,
    pub text: StateText,
    pub panel: DialogPanel,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DialogState<T> {
    pub span: SourceSpan,
    pub import_span: SourceSpan,
    pub initial: T,
    pub initial_span: SourceSpan,
    pub binding_span: SourceSpan,
    pub setter_span: SourceSpan,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DialogPanel {
    pub span: SourceSpan,
    pub tag_span: SourceSpan,
    pub import_span: SourceSpan,
    pub open_span: SourceSpan,
    pub read_span: SourceSpan,
    pub title: String,
    pub title_span: SourceSpan,
    pub confirm: DialogAction,
    pub cancel: DialogAction,
    pub text: Text,
}

/// span 与 handler_span 属于实际属性。声明和写入保留在该属性绑定的函数内。
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DialogAction {
    pub span: SourceSpan,
    pub handler_span: SourceSpan,
    pub declaration_span: SourceSpan,
    pub name_span: SourceSpan,
    /// 只有确认先写结果。取消仅关闭，不撤销上次结果。
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::protection::present"
    )]
    pub update: Option<StateUpdate>,
    pub close: StateUpdate<bool>,
}
