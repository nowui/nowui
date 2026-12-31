use serde::Serialize;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Trace {
    pub build_id: String,
    pub operation_id: String,
    pub trace_id: String,
    pub outcome: Outcome,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verification_id: Option<String>,
    pub input_count: usize,
    pub sql_count: usize,
    pub statements: Vec<Statement>,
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

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Statement {
    pub kind: &'static str,
    pub columns: Vec<String>,
    pub input_indexes: Vec<usize>,
    pub matched_indexes: Vec<usize>,
}

impl Trace {
    pub fn start(build_id: &str, operation_id: &str) -> Self {
        Self {
            build_id: build_id.into(),
            operation_id: operation_id.into(),
            trace_id: uuid::Uuid::new_v4().to_string(),
            outcome: Outcome::Rejected,
            verification_id: None,
            input_count: 0,
            sql_count: 0,
            statements: Vec::new(),
        }
    }

    pub(super) fn record(&mut self, statement: Statement) {
        self.statements.push(statement);
        self.sql_count = self.statements.len();
    }
}
