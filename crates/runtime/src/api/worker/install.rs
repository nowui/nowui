use super::*;
use serde_json::Value;
use std::collections::BTreeMap;

/// 安装范围在建表和每次打开时都由受信宿主固定。普通后台处理不需要调度表。
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Layout {
    Tasks,
    Scheduled,
    /// 仅新安装。每次领取独立登记，首次处理前须确认本代已经开始。
    ScheduledStarts,
    Messages(Route),
    /// 两个消费者分别处理同一原事实，安装时核准两条不同的目标路径。
    Paired([Route; 2]),
}

impl Layout {
    pub(super) fn scheduled(self) -> bool {
        matches!(self, Self::Scheduled | Self::ScheduledStarts)
    }

    pub(super) fn routes(&self) -> &[Route] {
        match self {
            Self::Messages(r) => std::slice::from_ref(r),
            Self::Paired(pair) => pair,
            _ => &[],
        }
    }

    pub(super) fn validate(self) -> Result<()> {
        for r in self.routes() {
            r.validate()?
        }
        if let Self::Paired([a, b]) = self
            && (a.consumer == b.consumer || a.destination == b.destination || a.target == b.target)
        {
            return Err(Error::Plan);
        }
        Ok(())
    }

    fn ddl(self) -> &'static str {
        match self {
            Self::Tasks => include_str!("tables.sql"),
            Self::Messages(_) | Self::Paired(_) => concat!(
                include_str!("tables.sql"),
                "\n",
                include_str!("messages.sql")
            ),
            Self::ScheduledStarts => concat!(
                include_str!("tables.sql"),
                "\n",
                include_str!("../schedule/tables.sql"),
                "\n",
                include_str!("attempts.sql")
            ),
            Self::Scheduled => concat!(
                include_str!("tables.sql"),
                "\n",
                include_str!("../schedule/tables.sql")
            ),
        }
    }
}

impl<A: Authority> Worker<A> {
    pub fn bind(
        database: Database,
        scope: Uuid,
        layout: Layout,
        authority: A,
        installation: String,
    ) -> Result<Self> {
        if scope.is_nil() || installation.len() != 64 {
            return Err(Error::Plan);
        }
        layout.validate()?;
        let (pool, target) = database.background_pool()?;
        Ok(Self {
            pool,
            target,
            scope,
            authority,
            instance: Uuid::new_v4(),
            consumer: None,
            drain_until: OnceLock::new(),
            layout,
            installation,
        })
    }

    /// 仅由受信初始化进程显式调用。普通服务启动不会建表。
    pub async fn initialize(
        database: Database,
        owner: Database,
        scope: Uuid,
        layout: Layout,
    ) -> Result<String> {
        if scope.is_nil() {
            return Err(Error::Plan);
        }
        Deadline::run(async |deadline| {
            let _permit = capacity::admit(&capacity::process().background, 0)?;
            layout.validate()?;
            let (pool, target) = database.background_pool()?;
            let conn = Lease::acquire(&pool).await?;
            target.verify(conn.shared()).await?;
            conn.release();
            let mut admin = owner.owner(&target).await?;
            let tx = admin.transaction().await?;
            target.verify_owner(tx.client(), owner.user()).await?;
            let role = nowui_ir::quote_identifier(&target.user);
            tx.batch_execute(&layout.ddl().replace("{role}", &role))
                .await?;
            let id = fingerprint(&tx, &target, scope, layout).await?;
            deadline.dispatch()?;
            tx.commit().await.map_err(|_| Error::CommitUnknown)?;
            Ok(id)
        })
        .await
    }

    pub(super) async fn check(&self, tx: &Transaction<'_>) -> Result<()> {
        tx.batch_execute(
            "LOCK TABLE __nowui_task, __nowui_task_record, __nowui_task_audit IN ACCESS SHARE MODE",
        )
        .await?;
        if self.tracks_starts() {
            tx.batch_execute("LOCK TABLE __nowui_claim, __nowui_start IN ACCESS SHARE MODE")
                .await?;
        }
        if self.layout.scheduled() {
            tx.batch_execute("LOCK TABLE __nowui_schedule, __nowui_trigger IN ACCESS SHARE MODE")
                .await?;
        }
        if !self.layout.routes().is_empty() {
            tx.batch_execute(
                "LOCK TABLE __nowui_message, __nowui_message_effect IN ACCESS SHARE MODE",
            )
            .await?;
        }
        self.target.verify(tx.client()).await?;
        if fingerprint(tx, &self.target, self.scope, self.layout).await? != self.installation {
            return Err(Error::Protection);
        }
        Ok(())
    }
}

async fn fingerprint(
    tx: &Transaction<'_>,
    target: &Target,
    scope: Uuid,
    layout: Layout,
) -> Result<String> {
    let mut tables = vec!["__nowui_task", "__nowui_task_record", "__nowui_task_audit"];
    if layout == Layout::ScheduledStarts {
        tables.extend(["__nowui_claim", "__nowui_start"]);
    }
    if layout.scheduled() {
        tables.extend(["__nowui_schedule", "__nowui_trigger"]);
    }
    if !layout.routes().is_empty() {
        tables.extend(["__nowui_message", "__nowui_message_effect"]);
    }
    let mut facts = BTreeMap::new();
    for r in tx
        .query(
            include_str!("../catalog.sql"),
            &[&tables, &target.user, &true],
        )
        .await?
    {
        let name: String = r.try_get(0)?;
        let info: Value = r.try_get(1)?;
        let file: u32 = r.try_get(2)?;
        if file == 0
            || info["kind"] != "r"
            || info["persistence"] != "p"
            || info["partition"] != false
            || info["policies"] != false
            || info["permissions"][1] != true
            || info["validated"] != true
            || !info["triggers"].is_null()
        {
            return Err(Error::Protection);
        }
        facts.insert(name, (file, info));
    }
    if facts.len() != tables.len() {
        return Err(Error::Protection);
    }
    let original = (target.observed()?, scope.as_bytes(), layout.ddl(), facts);
    match layout {
        Layout::Messages(route) => {
            nowui_ir::digest(&(original, route.ids().map(|id| id.to_string())))
        }
        Layout::Paired(pair) => {
            nowui_ir::digest(&(original, pair.map(|r| r.ids().map(|id| id.to_string()))))
        }
        _ => nowui_ir::digest(&original),
    }
    .map_err(|_| Error::Protection)
}
