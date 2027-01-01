-- 每个安装在独立空模式中。服务角色不得改动已登记输入或覆盖原项结论。
CREATE TABLE __nowui_task (
    id uuid PRIMARY KEY,
    source_revision uuid NOT NULL,
    mapping_revision uuid NOT NULL,
    shard integer NOT NULL CHECK (shard >= 0),
    due timestamptz NOT NULL,
    items uuid[] NOT NULL CHECK (cardinality(items) BETWEEN 1 AND 4096),
    segment integer NOT NULL CHECK (segment BETWEEN 1 AND 100),
    allow_reject boolean NOT NULL,
    through integer NOT NULL DEFAULT 0 CHECK (through BETWEEN 0 AND cardinality(items)),
    cancelled boolean NOT NULL DEFAULT false,
    holder uuid,
    generation bigint NOT NULL DEFAULT 0 CHECK (generation >= 0),
    until_at timestamptz,
    CHECK ((holder IS NULL) = (until_at IS NULL)),
    CHECK (holder IS NULL OR (NOT cancelled AND through < cardinality(items)))
);
CREATE INDEX __nowui_due ON __nowui_task (source_revision,mapping_revision,shard,due,id)
    WHERE NOT cancelled AND through < cardinality(items);

-- 记录本身就是本地效果。成功与拒绝都只能逐位置登记一次。
CREATE TABLE __nowui_task_record (
    task uuid NOT NULL,
    position integer NOT NULL CHECK (position > 0),
    item uuid NOT NULL,
    reason integer CHECK (reason BETWEEN 1 AND 65535),
    audit uuid NOT NULL,
    PRIMARY KEY(task,position)
);
CREATE TABLE __nowui_task_audit (
    audit uuid PRIMARY KEY,
    task uuid NOT NULL,
    holder uuid NOT NULL,
    generation bigint NOT NULL CHECK (generation > 0),
    starts integer NOT NULL,
    ends integer NOT NULL CHECK (ends >= starts),
    -- 只为实际提交的本地效果保留语句开始时间。领取和登记均早于实际写回。
    started_at timestamptz NOT NULL DEFAULT statement_timestamp(),
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE(task,starts)
);
GRANT SELECT, INSERT(id,source_revision,mapping_revision,shard,due,items,segment,allow_reject),
    UPDATE(through,cancelled,holder,generation,until_at) ON __nowui_task TO {role};
GRANT SELECT, INSERT ON __nowui_task_record, __nowui_task_audit TO {role};
