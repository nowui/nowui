//! 编译器、Server 和 Graph 共用的 API 计划。计划内按模型名和字段名引用，
//! 跨版本核对使用声明的永久身份。table 和 column 为原名转换的单数 snake_case，
//! 不附加前后缀，保持未加引号的原值。生成 SQL 时逐个引用标识符，包括保留字。
mod access;
mod aggregate;
mod assembly;
mod bounded;
pub mod client;
mod collection;
mod collection_save;
mod create_archive;
mod digest;
mod group_source;
mod grouped;
mod protection;
mod relation;
mod service_lock;
pub mod sheet;
mod writes;

pub use access::{AccessException, AccessMode};
pub use aggregate::{
    AggregateOrderBy, AggregateOrderKind, AggregateQuery, Extremum, ExtremumKind, TotalQuery,
};
pub use assembly::{
    Application, Assembly, GroupMember, ImportSite, OperationGroup, Package, ServiceCall,
    ServiceLock,
};
pub use bounded::{BoundedQuery, OnMissing, ReadBound, UniqueMatch};
pub use collection::CollectionQuery;
pub use collection_save::{
    CollectionLock, CollectionSave, SaveDelete, SaveError, SaveInput, SaveInsert,
};
pub use digest::{digest, digest_bytes};
pub use grouped::{
    Aggregate, Comparison, Condition, GroupSites, GroupedQuery, PredicateValue, Preview,
    invalid_predicate_span,
};
pub use protection::{
    Access, Authentication, AuthenticationField, AuthenticationIntent, AuthenticationSite,
    DirectPage, Mask, Masked, ProtectedColumn, ProtectedInput, ProtectedPair, RelatedPage,
    Sensitive,
};
pub use relation::Relation;
use serde::{Deserialize, Serialize};
pub use writes::{
    AtomicCommand, AtomicWrite, CommandResult, Create, CreateSites, Delete, DeleteLock, Insert,
    InsertValue, KeyPrefix, LockMode, ModelWrite, ReadBackSites, VariantBranch, VariantCommand,
};

/// Field.integer 使用 PostgreSQL bigint 存储，取值仍受 JavaScript 安全整数范围约束。
pub const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

/// 永久身份采用 UUIDv4。保存声明时统一为小写。
pub fn uuid_v4(id: &str) -> bool {
    let bytes = id.as_bytes();
    bytes.len() == 36
        && bytes[14] == b'4'
        && matches!(bytes[19], b'8' | b'9' | b'a' | b'b')
        && bytes.iter().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => *b == b'-',
            _ => b.is_ascii_hexdigit(),
        })
}

/// 额外声明的错误码最长 63 字节，不能冒用框架保留的执行或提交状态。
pub fn valid_declared_error(code: &str) -> bool {
    code.len() <= 63
        && code.as_bytes().first().is_some_and(u8::is_ascii_uppercase)
        && code
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
        && !matches!(
            code,
            "INVALID_INPUT"
                | "LIMIT"
                | "FORBIDDEN"
                | "BUILD_MISMATCH"
                | "DATABASE_UNVERIFIED"
                | "OVERLOADED"
                | "EXECUTION_FAILED"
                | "CONFLICT"
                | "COMMIT_UNKNOWN"
                | "CANCELLED"
        )
}

/// 只用于已验证计划中的单个 PostgreSQL 标识符。数据值始终通过参数绑定。
pub fn quote_identifier(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ApiPlan {
    /// 服务端、客户端和执行证据共同核对的编译产物标识。
    pub build_id: String,
    /// 同版 SourceFacts 的输入版本。
    pub revision: String,
    pub max_request_bytes: u32,
    pub assembly: Assembly,
    /// 以下仅包含应用选中的操作及实际依赖的模型。
    pub models: Vec<Model>,
    pub operations: Vec<Operation>,
}

impl ApiPlan {
    fn model_by_id(&self, module_id: &str, model_id: &str) -> Option<&Model> {
        self.models
            .iter()
            .find(|m| m.module_id == module_id && m.id == model_id)
    }
}

/// 相对 tsconfig 所在目录，UTF-16 码元偏移，左闭右开。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SourceSpan {
    pub file: String,
    pub start: u32,
    pub end: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Model {
    pub module_id: String,
    pub id: String,
    pub name: String,
    pub table: String,
    pub fields: Vec<Field>,
    /// 声明的唯一组合。带条件时只保护满足条件的行，实际写入保护另验。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unique: Vec<KeyGroup>,
    /// 普通索引只描述访问路径，不提供唯一性证明。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub indexes: Vec<KeyGroup>,
    pub span: SourceSpan,
}

/// 无条件组定位到内层数组，条件唯一组定位到整个对象。成员按声明顺序保留。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct KeyGroup {
    pub fields: Vec<KeyMember>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub predicate: Option<KeyPredicate>,
    pub span: SourceSpan,
}

/// 条件唯一的声明或查询条件。字段身份属于同一模型，位置指向各自的比较。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum KeyPredicate {
    IsNull {
        field_id: String,
        span: SourceSpan,
        field_span: SourceSpan,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KeyMember {
    /// 本模型中该字段的永久身份。span 指向对回调参数字段的完整访问。
    pub field_id: String,
    pub span: SourceSpan,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Field {
    pub id: String,
    pub name: String,
    pub column: String,
    pub kind: FieldKind,
    /// 仅枚举字段声明合法键，按当前源码顺序记录。跨版本按键集合比较。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub enum_values: Vec<EnumValue>,
    /// 仅精确小数声明总位数、小数位数及可选的币种来源。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decimal: Option<DecimalSpec>,
    /// reference 指向的模型名。
    pub references: Option<String>,
    pub nullable: bool,
    pub max_length: Option<u32>,
    /// 普通整数的上下限均含端点，未声明的一侧取安全整数边界。
    pub min: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max: Option<i64>,
    pub default: Option<FieldDefault>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "protection::present"
    )]
    pub sensitive: Option<Sensitive>,
    pub span: SourceSpan,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EnumValue {
    /// 解码后的稳定键，身份限定在所属字段内。区分大小写，不做 Unicode 归一化。
    pub key: String,
    /// 整个字符串字面量的位置，包括引号。
    pub span: SourceSpan,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DecimalSpec {
    /// 总位数 1 至 1000，整数部分最多占 precision - scale 位。
    pub precision: u16,
    /// 固定小数位数，范围为 0 至 precision。
    pub scale: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub currency: Option<CurrencyRef>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CurrencyRef {
    /// 同一模型的币种字段永久身份。
    pub field_id: String,
    /// 声明中 currency 对应的完整字符串字面量。
    pub span: SourceSpan,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FieldKind {
    PrimaryKey,
    Reference,
    Text,
    Integer,
    Boolean,
    Enum,
    /// 有符号 64 位整数，传输使用十进制字符串。
    Int64,
    Decimal,
    Currency,
    /// 日历日期 YYYY-MM-DD，年份 0001 至 9999。
    DateOnly,
    /// 当日钟点 HH:mm:ss.ffffff，不含日期和时区。
    TimeOnly,
    /// 本地日期时间 YYYY-MM-DDTHH:mm:ss.ffffff，不推断时区。
    LocalDateTime,
    /// UTC 瞬时，保留六位微秒。只有声明可空时才允许真实空值。
    Instant,
    Version,
    /// 系统写入的创建时刻，非空 UTC 瞬时，精确到微秒。
    CreatedAt,
    /// 系统随版本维护的最后修改时刻，不能替代版本条件。
    UpdatedAt,
}

impl FieldKind {
    /// 三个只读系统字段都从所属模型的永久身份派生。
    pub fn is_system(self) -> bool {
        matches!(self, Self::Version | Self::CreatedAt | Self::UpdatedAt)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FieldDefault {
    Null,
    Boolean(bool),
    Integer(i64),
    Text(String),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Operation {
    /// 始终为选中操作的声明模块。执行和授权只认根操作。
    pub module_id: String,
    pub id: String,
    pub name: String,
    pub span: SourceSpan,
    /// 普通操作省略时要求登录并取得操作授权。认证命令仅在其自身意图中声明访问方式。
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "protection::present"
    )]
    pub access: Option<AccessException>,
    /// 从根操作开始，按调用顺序记录。直接读取不产生此字段。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub service_calls: Vec<ServiceCall>,
    /// 普通操作指向执行点，互斥命令指向根判别条件。
    pub execute: SourceSpan,
    pub action: Action,
}

impl Operation {
    /// 模型和锁由最终执行的模块提供。授权与事务仍归根操作。
    pub fn provider_id(&self) -> &str {
        self.service_calls
            .last()
            .map_or(&self.module_id, |call| &call.module_id)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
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

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Query {
    pub model: String,
    pub projection: Vec<Projection>,
    pub filters: Vec<Filter>,
    /// 按 filters 顺序只记录受保护筛选的请求来源。
    #[serde(
        default,
        skip_serializing_if = "Vec::is_empty",
        deserialize_with = "protection::inputs"
    )]
    pub protected_inputs: Vec<ProtectedInput>,
    /// 每次 whereExists 单独判断，不能把同一外键上的不同子查询合并。
    /// 条件编号先排 filters，再依次展开各组 conditions。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub exists: Vec<Exists>,
    pub order_by: Vec<OrderBy>,
    pub page: Page,
}

impl Query {
    /// 找到第一处顺序或位置不符的筛选。where 先读行字段，wherePresent 先取请求输入。
    pub fn invalid_filter_span(&self, declaration: &SourceSpan) -> Option<&SourceSpan> {
        let page = &self.page.span;
        let limit = self.order_by.first().map_or(page.start, |o| o.span.start);
        let first_filter = self
            .filters
            .first()
            .map_or(limit, |f| f.span.start)
            .min(self.exists.first().map_or(limit, |g| g.span.start));
        let mut end = declaration.end;
        for (index, filter) in self.filters.iter().enumerate() {
            if let Some(alias) = &filter.input_alias {
                // 声明顺序可以不同于使用顺序。至多 62 项，只核对实际使用的别名。
                let overlaps = self.filters[..index]
                    .iter()
                    .filter_map(|f| f.input_alias.as_ref())
                    .any(|other| {
                        alias.span.start < other.source_span.end
                            && other.span.start < alias.source_span.end
                    });
                if filter.required
                    || overlaps
                    || [declaration, &alias.span, &alias.source_span]
                        .iter()
                        .any(|s| s.file != page.file || s.start >= s.end)
                    || alias.span.start < declaration.end
                    || alias.span.end > alias.source_span.start
                    || alias.source_span.end > first_filter
                {
                    return Some(&alias.span);
                }
            }
            let site = &filter.span;
            let (first, second) = if filter.required {
                (&filter.field.span, &filter.input_span)
            } else {
                (&filter.input_span, &filter.field.span)
            };
            if [site, first, second]
                .iter()
                .any(|s| s.file != page.file || s.start >= s.end)
                || end > site.start
                || site.end > first.start
                || first.end > second.start
                || second.end > limit
            {
                return Some(site);
            }
            end = second.end;
        }
        // whereExists 与普通筛选可以交错。具名谓词的函数体可以在其他文件。
        end = declaration.end;
        for group in &self.exists {
            let site = &group.span;
            if site.file != page.file
                || end > site.start
                || site.start >= site.end
                || site.end > limit
            {
                return Some(site);
            }
            end = site.end;
        }
        None
    }
}

/// 一组条件须由同一条可见子项满足。外键指向查询模型的主键。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Exists {
    pub foreign_key: FieldRef,
    pub conditions: Vec<Condition>,
    pub span: SourceSpan,
}

/// 直接字段属于查询模型。关联字段沿查询模型的 via 外键指向 model.field。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FieldRef {
    pub model: String,
    pub field: String,
    pub via: Option<String>,
    pub span: SourceSpan,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Projection {
    pub name: String,
    pub field: FieldRef,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "protection::present"
    )]
    pub masked: Option<Box<Masked>>,
    pub span: SourceSpan,
}

/// Request 中一次 with 的显式设置。未声明的限制沿用原模型字段。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InputConstraint {
    pub field_id: String,
    /// Request 中 Model.fields.列 的列名。
    pub source_span: SourceSpan,
    /// with 的参数对象，区别于执行表达式里的 inputSpan。
    pub span: SourceSpan,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_length: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max: Option<i64>,
    /// 只能显式排除 null，输入能否缺省仍由原用途决定。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub nullable: Option<bool>,
}

/// wherePresent 使用的局部 const。分别定位声明标识符与直接读取的原输入属性。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InputAlias {
    pub span: SourceSpan,
    pub source_span: SourceSpan,
}

/// 仅输入缺项才跳过该条件，多个条件取交集。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Filter {
    /// 原请求字段名。使用别名时，input_span 仍指调用内的实际参数。
    pub input: String,
    pub input_span: SourceSpan,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_alias: Option<Box<InputAlias>>,
    /// where 必填，wherePresent 只在原输入缺项时跳过。能否为 null 由列和输入限制决定。
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub required: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_constraint: Option<Box<InputConstraint>>,
    pub field: FieldRef,
    pub operator: Operator,
    pub span: SourceSpan,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Operator {
    Equal,
    Includes,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OrderBy {
    pub field: FieldRef,
    pub direction: Direction,
    pub span: SourceSpan,
}

/// 普通分页或有界列表中，依次核对每个 orderBy 方法及其字段。
/// 经服务转调时，传入实际执行查询的函数声明。
pub fn invalid_order_span<'a>(
    terms: &'a [OrderBy],
    declaration: &SourceSpan,
    execute: &SourceSpan,
) -> Option<&'a SourceSpan> {
    let mut end = declaration.end;
    for term in terms {
        let site = &term.span;
        let column = &term.field.span;
        if [declaration, site, column, execute]
            .iter()
            .any(|s| s.file != execute.file || s.start >= s.end)
            || end > site.start
            || site.end > column.start
            || column.end > execute.start
        {
            return Some(site);
        }
        end = column.end;
    }
    None
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Direction {
    Asc,
    Desc,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Page {
    pub default_page_size: u32,
    pub max_page_size: u32,
    pub span: SourceSpan,
}

/// 同一批在一个事务中执行。key 与 version 同时匹配，每项只写实际提供的 set 列。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Command {
    pub model: String,
    pub items: String,
    pub min_items: u32,
    pub max_items: u32,
    pub set: Vec<Assignment>,
    /// 按 set 顺序只记录受保护原列的输入，普通赋值不占位置。
    #[serde(
        default,
        skip_serializing_if = "Vec::is_empty",
        deserialize_with = "protection::inputs"
    )]
    pub protected_inputs: Vec<ProtectedInput>,
    pub key: Assignment,
    pub version: Assignment,
    /// 与主键、旧版本同时匹配的原行状态。只用于筛选，不占请求字段。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub precondition: Option<Box<Condition>>,
    /// null 表示普通命令，receipt 只表示声明了回执要求。两者都须保护同一次提交。
    #[serde(deserialize_with = "Option::deserialize")]
    pub recovery: Option<Recovery>,
    /// 仅有回执承诺时记录 recovery 字符串字面量，不能以执行点替代。
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "protection::present"
    )]
    pub recovery_span: Option<SourceSpan>,
    /// 省略时只确认提交。互斥分支和服务转调不交付结果。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Box<CommandResult>>,
    pub span: SourceSpan,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Assignment {
    pub field: String,
    pub input: String,
    pub input_span: SourceSpan,
    /// 仅允许用于 set，键和版本条件不得附加此项。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_constraint: Option<Box<InputConstraint>>,
    pub span: SourceSpan,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Recovery {
    Receipt,
}

#[test]
fn declared_errors_are_bounded_and_separate_from_framework_errors() {
    for code in ["A", "A_0", &"A".repeat(63)] {
        assert!(valid_declared_error(code));
    }
    for code in [
        "",
        "_A",
        "1A",
        "A-B",
        "bad_case",
        "A甲",
        &"A".repeat(64),
        "INVALID_INPUT",
        "LIMIT",
        "FORBIDDEN",
        "BUILD_MISMATCH",
        "DATABASE_UNVERIFIED",
        "OVERLOADED",
        "EXECUTION_FAILED",
        "CONFLICT",
        "COMMIT_UNKNOWN",
        "CANCELLED",
    ] {
        assert!(!valid_declared_error(code), "{code}");
    }
}
