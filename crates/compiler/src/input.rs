//! 前端解析出的声明与调用，还没有核对语义。只有通过校验的部分能进入 ApiPlan。
use std::collections::HashMap;

use nowui_ir::{Assignment, Direction, FieldDefault, FieldKind, Operator, Recovery, SourceSpan};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Input {
    pub revision: String,
    pub line_starts: HashMap<String, Vec<u32>>,
    pub assembly: nowui_ir::Assembly,
    pub modules: Vec<Module>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Module {
    pub module_id: String,
    pub models: Vec<Model>,
    pub contracts: Vec<Contract>,
    pub locks: Vec<LockDefinition>,
    pub operations: Vec<Operation>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LockDefinition {
    pub id: String,
    pub name: String,
    pub key_name: String,
    pub key: nowui_ir::FieldRef,
    pub declaration_span: SourceSpan,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Model {
    pub id: String,
    pub name: String,
    pub span: SourceSpan,
    pub fields: Vec<Field>,
    pub unique: Vec<nowui_ir::KeyGroup>,
    pub indexes: Vec<nowui_ir::KeyGroup>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Field {
    pub id: String,
    pub name: String,
    pub span: SourceSpan,
    pub kind: FieldKind,
    pub sensitive: Option<nowui_ir::Sensitive>,
    #[serde(default)]
    pub enum_values: Vec<nowui_ir::EnumValue>,
    pub decimal: Option<nowui_ir::DecimalSpec>,
    pub references: Option<String>,
    #[serde(default)]
    pub nullable: bool,
    pub min: Option<i64>,
    pub max: Option<i64>,
    pub max_length: Option<u32>,
    pub default: Option<FieldDefault>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Contract {
    pub name: String,
    pub factory: String,
    pub span: SourceSpan,
    pub fields: Vec<Parameter>,
    pub page: Option<PageOptions>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PageOptions {
    pub default_page_size: Option<u32>,
    pub max_page_size: Option<u32>,
    pub span: SourceSpan,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Parameter {
    pub name: String,
    pub span: SourceSpan,
    pub array: Option<Array>,
    pub keys: Option<KeyArray>,
    pub variant: Option<Box<Variant>>,
    pub source: Option<Column>,
    pub constraint: Option<Constraint>,
    pub computed: Option<Computed>,
    #[serde(default)]
    pub optional: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Variant {
    pub tag: String,
    pub tag_span: SourceSpan,
    pub span: SourceSpan,
    pub branches: [Branch; 2],
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Branch {
    pub name: String,
    pub span: SourceSpan,
    pub request: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Constraint {
    pub span: SourceSpan,
    pub max_length: Option<u32>,
    pub min: Option<i64>,
    pub max: Option<i64>,
    pub nullable: Option<bool>,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Computed {
    Password {
        span: SourceSpan,
    },
    VerificationCode {
        span: SourceSpan,
    },
    VerificationId {
        span: SourceSpan,
    },
    Masked {
        column: Column,
        masked: Box<nowui_ir::Masked>,
    },
    Int64,
    CollectionVersion {
        column: Column,
    },
    Boolean,
    Count,
    Sum(Sum),
    Extremum {
        operation: nowui_ir::ExtremumKind,
        column: Column,
    },
    Object {
        row: String,
        nullable: bool,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Sum {
    pub column: Column,
    pub nullable: bool,
    pub span: SourceSpan,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KeyArray {
    pub column: Column,
    pub min_items: u32,
    pub max_items: Option<u32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Array {
    pub row: String,
    pub min_items: u32,
    pub max_items: Option<u32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Column {
    pub model: String,
    pub field: String,
    pub span: SourceSpan,
    pub via_model: Option<String>,
    pub via: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Operation {
    pub id: String,
    pub name: String,
    pub request: Option<String>,
    pub span: SourceSpan,
    pub access: Option<nowui_ir::AccessException>,
    pub execute: SourceSpan,
    #[serde(default)]
    pub service_calls: Vec<nowui_ir::ServiceCall>,
    pub action: Action,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Action {
    Authentication(Box<Authentication>),
    Query(Query),
    BoundedQuery(Box<BoundedQuery>),
    CollectionQuery(Box<CollectionQuery>),
    CollectionSave(Box<CollectionSave>),
    AggregateQuery(Box<AggregateQuery>),
    TotalQuery(Box<TotalQuery>),
    GroupedQuery(Box<GroupedQuery>),
    Command(Command),
    VariantCommand(Box<VariantCommand>),
    Create(Box<Create>),
    Delete(Delete),
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BoundedQuery {
    pub model: String,
    pub selected: String,
    pub order_by: Vec<OrderBy>,
    pub bound: ReadBound,
    pub response: String,
    pub result: String,
    pub result_span: SourceSpan,
    pub on_missing: Option<Box<OnMissing>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OnMissing {
    pub code: String,
    pub declaration_span: SourceSpan,
    pub binding_span: SourceSpan,
    pub test_span: SourceSpan,
    pub fail_span: SourceSpan,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CollectionQuery {
    pub response: String,
    pub scope: String,
    pub scope_span: SourceSpan,
    pub parent_model: String,
    pub scope_row: String,
    pub parent: UniqueInput,
    pub one: SourceSpan,
    pub on_missing: OnMissing,
    pub items: String,
    pub items_binding_span: SourceSpan,
    pub result_span: SourceSpan,
    pub child_model: String,
    pub member_row: String,
    pub filter: UniqueInput,
    pub order_by: OrderBy,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum ReadBound {
    One(One),
    KeySet { key: Assignment },
    UniqueSet(UniqueSet),
    Limit { limit: u32, span: SourceSpan },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct One {
    pub keys: Vec<UniqueInput>,
    pub predicate: Option<IsNull>,
    pub where_span: SourceSpan,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UniqueSet {
    pub items: String,
    pub items_span: SourceSpan,
    pub keys: Vec<UniqueInput>,
    pub where_span: SourceSpan,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UniqueInput {
    pub field: String,
    pub input: String,
    pub span: SourceSpan,
    pub field_span: SourceSpan,
    pub input_span: SourceSpan,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IsNull {
    pub field: String,
    pub span: SourceSpan,
    pub field_span: SourceSpan,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TotalQuery {
    pub model: String,
    pub selected: String,
    pub conditions: Vec<nowui_ir::Condition>,
    pub where_span: SourceSpan,
    pub response: String,
    pub result: String,
    pub result_span: SourceSpan,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AggregateQuery {
    pub model: String,
    pub selected: String,
    pub conditions: Vec<nowui_ir::Condition>,
    pub where_span: SourceSpan,
    pub key: nowui_ir::FieldRef,
    pub group_span: SourceSpan,
    pub sum_order: SumOrder,
    pub key_order: nowui_ir::OrderBy,
    pub limit: u32,
    pub limit_span: SourceSpan,
    pub response: String,
    pub result: String,
    pub result_span: SourceSpan,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SumOrder {
    pub projection: String,
    pub name: String,
    pub direction: Direction,
    pub span: SourceSpan,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupedQuery {
    pub model: String,
    pub header: String,
    pub output: String,
    pub key: String,
    pub inline_page: PageOptions,
    pub order_by: Vec<nowui_ir::OrderBy>,
    pub foreign_key: nowui_ir::FieldRef,
    pub conditions: Vec<nowui_ir::Condition>,
    pub aggregate: String,
    pub aggregate_key: nowui_ir::FieldRef,
    pub aggregate_span: SourceSpan,
    pub index_key: String,
    pub preview: String,
    pub preview_key: nowui_ir::FieldRef,
    pub preview_order: Vec<nowui_ir::OrderBy>,
    pub preview_span: SourceSpan,
    pub limit: u32,
    pub missing_error: String,
    pub missing_error_span: SourceSpan,
    pub mapping: Vec<Mapping>,
    pub sites: nowui_ir::GroupSites,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Mapping {
    pub name: String,
    pub role: String,
    pub field: String,
    pub span: SourceSpan,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Query {
    pub model: String,
    pub selected: String,
    pub response: String,
    pub filters: Vec<Filter>,
    pub exists: Vec<nowui_ir::Exists>,
    pub inline_page: Option<PageOptions>,
    pub order_by: Vec<OrderBy>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Filter {
    pub input: String,
    pub input_span: SourceSpan,
    pub input_alias: Option<Box<nowui_ir::InputAlias>>,
    pub required: bool,
    pub field: Column,
    pub operator: Operator,
    pub span: SourceSpan,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OrderBy {
    pub field: Column,
    pub direction: Direction,
    pub span: SourceSpan,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Command {
    pub model: String,
    pub items: String,
    pub set: Vec<Assignment>,
    pub guards: Vec<Assignment>,
    pub precondition: Option<Box<nowui_ir::Condition>>,
    pub span: SourceSpan,
    #[serde(deserialize_with = "Option::deserialize")]
    pub recovery: Option<Recovery>,
    pub recovery_span: Option<SourceSpan>,
    pub result: Option<Box<ReadBack>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommandOutput {
    pub response: String,
    pub name: String,
    pub return_span: SourceSpan,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReadBack {
    pub output: CommandOutput,
    pub input_key: String,
    pub input_key_span: SourceSpan,
    pub key: nowui_ir::FieldRef,
    pub selected: String,
    pub order_by: nowui_ir::OrderBy,
    pub execute: SourceSpan,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VariantCommand {
    pub source: String,
    pub tag: String,
    pub selected: String,
    pub selected_span: SourceSpan,
    pub arms: [Arm; 2],
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Arm {
    pub execute: SourceSpan,
    pub command: Command,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Delete {
    pub model: String,
    pub items: String,
    pub guards: Vec<Assignment>,
    pub lock: Option<Box<LockCall>>,
    pub span: SourceSpan,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LockCall {
    pub id: String,
    pub slot: String,
    pub mode: nowui_ir::LockMode,
    pub key_name: String,
    pub items: String,
    pub input: String,
    pub call_span: SourceSpan,
    pub items_span: SourceSpan,
    pub input_span: SourceSpan,
    pub locked_span: SourceSpan,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Create {
    pub parent: Insert,
    pub child: Insert,
    pub path: KeyPrefix,
    pub foreign_key: nowui_ir::FieldRef,
    pub result: CommandOutput,
    pub recovery: Recovery,
    pub recovery_span: SourceSpan,
    pub sites: nowui_ir::CreateSites,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Insert {
    pub model: String,
    pub items: String,
    pub values: Vec<Assignment>,
    pub span: SourceSpan,
    pub execute: SourceSpan,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KeyPrefix {
    pub field: String,
    pub key: String,
    pub prefix: String,
    pub key_span: SourceSpan,
    pub span: SourceSpan,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CollectionSave {
    pub version_input: String,
    pub items: String,
    pub clear: String,
    pub target: String,
    pub lock: SaveLock,
    pub wanted: SourceSpan,
    pub invalid: nowui_ir::SaveError,
    pub parent_model: String,
    pub scope_row: String,
    pub parent: UniqueInput,
    pub one: SourceSpan,
    pub version_name: String,
    pub stale: nowui_ir::SaveError,
    pub child_model: String,
    pub current_row: String,
    pub member: String,
    pub filter: UniqueInput,
    pub order_by: OrderBy,
    pub list: SourceSpan,
    pub existing: SourceSpan,
    pub remove: SourceSpan,
    pub add: SourceSpan,
    pub unchanged: nowui_ir::SaveError,
    pub delete: nowui_ir::SaveDelete,
    pub insert: nowui_ir::SaveInsert,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveLock {
    pub id: String,
    pub slot: String,
    pub mode: nowui_ir::LockMode,
    pub key_name: String,
    pub input: String,
    pub call_span: SourceSpan,
    pub input_span: SourceSpan,
    pub locked_span: SourceSpan,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Authentication {
    pub access: nowui_ir::Access,
    pub access_span: SourceSpan,
    pub parameter_span: SourceSpan,
    pub input_span: SourceSpan,
    pub intent: Intent,
    pub response: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Intent {
    LoginWithPassword,
    SendLoginCode,
    LoginWithSms,
}
