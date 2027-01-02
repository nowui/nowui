use super::{
    Error,
    admission::Failure,
    db::{Bindings, ConnectionRecord},
};
use serde::Serialize;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Trace {
    #[serde(skip_serializing_if = "Option::is_none")]
    capacity: Option<Admission>,
    pub build_id: String,
    pub operation_id: String,
    pub trace_id: String,
    #[cfg(feature = "security-openssl")]
    #[serde(skip)]
    issued_id: uuid::Uuid,
    pub outcome: Outcome,
    /// 核对是独立只读调用。只有已获准交付的状态才可记录。
    #[cfg(feature = "security-openssl")]
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub(super) receipt_lookup: bool,
    #[cfg(feature = "security-openssl")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) receipt_status: Option<super::authorization::receipt::Status>,
    /// 仅记录实际触发并允许公开的声明错误，不能从零行或 HTTP 状态推断。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub declared_error: Option<String>,
    #[serde(flatten)]
    pub(super) verification: Verification,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) protection_failure: Option<Failure>,
    /// 进入直接批量操作后若无法确定数组长度，省略计数。入口拒绝仍记已处理的零项。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_count: Option<usize>,
    /// 同版互斥命令的分支下标。未知或缺失的判别值不能推断为 else。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch_index: Option<usize>,
    /// 直接更新或已选分支在执行前发现的原项输入错误。不能由未命中或权限拒绝反推。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub invalid_input_index: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_paths: Option<Vec<Vec<usize>>>,
    pub sql_count: usize,
    pub driver_call_count: usize,
    #[serde(
        skip_serializing_if = "ConnectionRecord::is_empty",
        serialize_with = "ConnectionRecord::serialize"
    )]
    pub(super) connection: ConnectionRecord,
    pub protection_check_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group_count: Option<usize>,
    /// 只报告提交前完成的结果核验。之后的保护确认和提交仍可能失败。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result_check: Option<ResultCheck>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub response_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache: Option<super::cache::Counts>,
    pub statements: Vec<Statement>,
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ResultCheck {
    Passed,
    Failed,
}

// 有效报告与本次准入结论一同出现，不能由后面的 HTTP 结果反推。
#[derive(Serialize)]
#[serde(
    tag = "verificationStatus",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(super) enum Verification {
    NotReached,
    Unavailable,
    Checked {
        verification_id: String,
        verification_allowed: bool,
    },
}

#[derive(Serialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Outcome {
    Read,
    Committed,
    RolledBack,
    Rejected,
    Unknown,
    Failed,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Statement {
    pub kind: &'static str,
    pub columns: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub condition_indexes: Option<Vec<usize>>,
    pub input_indexes: Vec<usize>,
    pub matched_indexes: Vec<usize>,
    // 整组删除的下标来自锁后按成员键升序读出的原组，不能与请求下标混用。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_indexes: Option<Vec<usize>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub matched_current_indexes: Option<Vec<usize>>,
    // 仅父行锁语句记录。资源按原项首次出现编号，观察完成后才有获锁下标。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resource_input_indexes: Option<Vec<Vec<usize>>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub acquired_resource_indexes: Option<Vec<usize>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub currency_checks: Option<Vec<CurrencyCheck>>,
    pub parameter_count: usize,
    pub binding_element_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub row_count: Option<usize>,
}

// 只保留原项、字段来源和比较结论。币种原值和提交值都不进入执行记录。
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CurrencyCheck {
    pub input_index: usize,
    pub currency_field_id: String,
    pub columns: Vec<String>,
    pub state: CurrencyState,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum CurrencyState {
    Retained,
    Same,
    Changed,
    Incomplete,
}

impl Statement {
    fn new(kind: &'static str, columns: Vec<String>, args: &Bindings) -> Self {
        Self {
            kind,
            columns,
            condition_indexes: None,
            input_indexes: Vec::new(),
            matched_indexes: Vec::new(),
            current_indexes: None,
            matched_current_indexes: None,
            resource_input_indexes: None,
            acquired_resource_indexes: None,
            currency_checks: None,
            parameter_count: args.parameter_count(),
            binding_element_count: args.element_count(),
            row_count: None,
        }
    }

    pub(super) fn write(
        kind: &'static str,
        columns: Vec<String>,
        input_indexes: Vec<usize>,
        args: &Bindings,
    ) -> Self {
        Self {
            input_indexes,
            ..Self::new(kind, columns, args)
        }
    }

    pub(super) fn read(
        kind: &'static str,
        columns: Vec<String>,
        condition_indexes: Vec<usize>,
        args: &Bindings,
    ) -> Self {
        Self {
            condition_indexes: Some(condition_indexes),
            ..Self::new(kind, columns, args)
        }
    }
}

#[derive(Serialize)]
struct Admission {
    role: Role,
    decision: Decision,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
enum Role {
    Online,
    #[cfg(feature = "security-openssl")]
    Recovery,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
enum Decision {
    Admitted,
    Full,
    #[cfg(feature = "security-openssl")]
    Hot,
    #[cfg(feature = "security-openssl")]
    Duplicate,
    #[cfg(feature = "security-openssl")]
    Conflict,
}

impl Trace {
    pub(super) fn online<'a>(
        &mut self,
        budget: &'a crate::BatchExecutor,
        bytes: usize,
    ) -> super::Result<crate::batch::Reservation<'a>> {
        self.reserve(Role::Online, budget, bytes)
    }

    #[cfg(feature = "security-openssl")]
    pub(super) fn lookup(
        &mut self,
        key: uuid::Uuid,
    ) -> super::Result<crate::batch::Reservation<'static>> {
        self.receipt_lookup = true;
        self.reserve(
            Role::Recovery,
            &super::capacity::process().recovery,
            key.as_bytes().len(),
        )
    }

    fn reserve<'a>(
        &mut self,
        role: Role,
        budget: &'a crate::BatchExecutor,
        bytes: usize,
    ) -> super::Result<crate::batch::Reservation<'a>> {
        if self.capacity.is_some() {
            return Err(Error::Forbidden);
        }
        let result = super::capacity::admit(budget, bytes);
        let decision = match &result {
            Ok(_) => Decision::Admitted,
            Err(Error::Busy) => Decision::Full,
            Err(_) => return result,
        };
        self.capacity = Some(Admission { role, decision });
        result
    }

    // 只记录取连接前的本地判断。持久化受理返回的冲突仍属于后续数据库阶段。
    #[cfg(feature = "security-openssl")]
    pub(super) fn row_rejected(&mut self, error: &Error) {
        let decision = match error {
            Error::Busy => Decision::Hot,
            Error::CommitUnknown => {
                self.outcome = Outcome::Unknown;
                Decision::Duplicate
            }
            Error::Conflict => Decision::Conflict,
            _ => return,
        };
        self.capacity = Some(Admission {
            role: Role::Online,
            decision,
        });
    }

    #[cfg(feature = "security-openssl")]
    pub(super) fn original_id(&self) -> super::Result<uuid::Uuid> {
        let mut buffer = uuid::Uuid::encode_buffer();
        let expected: &str = self.issued_id.hyphenated().encode_lower(&mut buffer);
        if self.trace_id != expected {
            return Err(super::Error::Forbidden);
        }
        Ok(self.issued_id)
    }

    pub fn start(build_id: &str, operation_id: &str) -> Self {
        let issued_id = uuid::Uuid::new_v4();
        Self {
            build_id: build_id.into(),
            operation_id: operation_id.into(),
            trace_id: issued_id.to_string(),
            #[cfg(feature = "security-openssl")]
            issued_id,
            outcome: Outcome::Rejected,
            capacity: None,
            #[cfg(feature = "security-openssl")]
            receipt_lookup: false,
            #[cfg(feature = "security-openssl")]
            receipt_status: None,
            declared_error: None,
            verification: Verification::NotReached,
            protection_failure: None,
            cache: None,
            input_count: Some(0),
            branch_index: None,
            invalid_input_index: None,
            input_paths: None,
            sql_count: 0,
            driver_call_count: 0,
            connection: ConnectionRecord::default(),
            protection_check_count: 0,
            group_count: None,
            result_check: None,
            result_count: None,
            response_bytes: None,
            statements: Vec::new(),
        }
    }

    pub(super) fn record(&mut self, statement: Statement) {
        self.statements.push(statement);
        self.sql_count = self.statements.len();
    }

    pub(super) fn item_error(&mut self, index: usize, error: &Error) {
        if *error == Error::Input
            && self.input_count.is_some_and(|count| index < count)
            && self.outcome == Outcome::Rejected
            && self.group_count.is_none()
            && self.statements.is_empty()
            && self.sql_count == 0
            && self.driver_call_count == 0
            && self.protection_check_count == 0
            && self.connection.is_empty()
        {
            self.invalid_input_index = Some(index);
        }
    }

    // 流须正常读完才有完整行数。中断时缺失，不能当作返回零行。
    pub(super) fn rows(&mut self, count: usize) {
        self.statements
            .last_mut()
            .expect("已登记业务语句")
            .row_count = Some(count);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio_postgres::types::Type;

    #[test]
    fn only_checked_requests_have_report_and_decision() {
        let mut trace = Trace::start("build", "operation");
        let start = serde_json::to_value(&trace).unwrap();
        assert_eq!(start["verificationStatus"], "notReached");
        assert!(start.get("verificationId").is_none());
        trace.verification = Verification::Unavailable;
        let unavailable = serde_json::to_value(&trace).unwrap();
        assert_eq!(unavailable["verificationStatus"], "unavailable");
        assert!(unavailable.get("verificationAllowed").is_none());
        trace.verification = Verification::Checked {
            verification_id: "report".into(),
            verification_allowed: false,
        };
        let checked = serde_json::to_value(&trace).unwrap();
        assert_eq!(checked["verificationStatus"], "checked");
        assert_eq!(checked["verificationId"], "report");
        assert_eq!(checked["verificationAllowed"], false);
    }

    #[test]
    fn later_revocation_preserves_the_original_decision_without_claiming_rollback() {
        let mut trace = Trace::start("build", "operation");
        trace.verification = Verification::Checked {
            verification_id: "report".into(),
            verification_allowed: true,
        };
        trace.protection_failure = Some(Failure::GuardUnconfirmed);
        trace.outcome = Outcome::Failed;
        let record = serde_json::to_value(trace).unwrap();
        assert_eq!(record["verificationStatus"], "checked");
        assert_eq!(record["verificationId"], "report");
        assert_eq!(record["verificationAllowed"], true);
        assert_eq!(record["protectionFailure"], "guardUnconfirmed");
        assert_eq!(record["outcome"], "failed");
        assert!(record.get("resultCount").is_none());
    }

    #[test]
    fn update_input_errors_keep_the_original_index_with_or_without_a_branch() {
        for branch in [None, Some(0)] {
            let mut trace = Trace::start("build", "operation");
            trace.input_count = Some(100);
            trace.branch_index = branch;
            trace.item_error(99, &Error::Input);
            let rejected = serde_json::to_value(trace).unwrap();
            assert_eq!(rejected["invalidInputIndex"], 99);
            assert_eq!(
                rejected.get("branchIndex"),
                branch.map(serde_json::Value::from).as_ref()
            );
        }
    }

    #[test]
    fn unlocated_denied_conflicting_or_executed_items_have_no_rejection_index() {
        let mut trace = Trace::start("build", "operation");
        trace.input_count = None;
        trace.item_error(0, &Error::Input);
        trace.input_count = Some(1);
        trace.item_error(1, &Error::Input);
        trace.item_error(0, &Error::Forbidden);
        trace.item_error(0, &Error::Conflict);
        trace.record(Statement::read(
            "updateLock",
            vec![],
            vec![0],
            &Bindings::default(),
        ));
        trace.item_error(0, &Error::Input);
        let record = serde_json::to_value(trace).unwrap();
        assert!(record.get("invalidInputIndex").is_none());
    }

    #[test]
    fn counts_actual_parameters_and_omits_unfinished_rows() {
        let mut args = Bindings::default();
        args.push(false, Type::BOOL);
        args.push_array(vec![Some(5_i64), None, Some(0)], Type::INT8_ARRAY);
        args.push_array(Vec::<String>::new(), Type::TEXT_ARRAY);
        let mut trace = Trace::start("build", "operation");
        trace.record(Statement::read("page", vec![], vec![0], &args));
        let pending = serde_json::to_value(&trace).unwrap();
        let statement = &pending["statements"][0];
        assert_eq!(statement["parameterCount"], args.params().len());
        assert_eq!(statement["bindingElementCount"], 4);
        assert!(statement.get("rowCount").is_none());
        assert_eq!(pending["driverCallCount"], 0);
        assert_eq!(pending["protectionCheckCount"], 0);
        trace.rows(0);
        assert_eq!(trace.statements[0].row_count, Some(0));
        let empty = serde_json::to_value(&trace).unwrap();
        assert!(empty.get("declaredError").is_none());
    }
}
