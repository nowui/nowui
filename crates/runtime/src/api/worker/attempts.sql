-- 只追加。续租不改写初始期限，重领不覆盖上一代，服务角色不能指定库时间。
CREATE TABLE __nowui_claim (
    task uuid NOT NULL,
    generation bigint NOT NULL CHECK (generation>0),
    holder uuid NOT NULL,
    through integer NOT NULL CHECK (through BETWEEN 0 AND 4095),
    claimed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    initial_until timestamptz NOT NULL,
    PRIMARY KEY (task,generation)
);
CREATE TABLE __nowui_start (
    task uuid NOT NULL,
    generation bigint NOT NULL,
    started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (task,generation)
);
GRANT SELECT, INSERT(task,generation,holder,through,initial_until) ON __nowui_claim TO {role};
GRANT SELECT, INSERT(task,generation) ON __nowui_start TO {role};
