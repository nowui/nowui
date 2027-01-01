-- 受信宿主持有原修订和固定输入。库内仅允许推进位置，不能重写已登记的合同。
CREATE TABLE __nowui_schedule (
    plan uuid NOT NULL,
    revision uuid NOT NULL,
    from_us bigint NOT NULL,
    until_us bigint NOT NULL CHECK (until_us > from_us),
    contract text NOT NULL,
    through_us bigint CHECK (through_us >= from_us AND through_us < until_us),
    PRIMARY KEY(plan,revision),
    UNIQUE(plan,from_us)
);
CREATE TABLE __nowui_trigger (
    plan uuid NOT NULL,
    revision uuid NOT NULL,
    at_us bigint NOT NULL,
    task uuid NOT NULL UNIQUE,
    registered_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY(plan,revision,at_us),
    UNIQUE(plan,at_us)
);
GRANT SELECT, INSERT(plan,revision,from_us,until_us,contract), UPDATE(through_us) ON __nowui_schedule TO {role};
GRANT SELECT, INSERT(plan,revision,at_us,task) ON __nowui_trigger TO {role};
