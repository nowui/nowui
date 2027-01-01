-- 直达待办本身保存原事实引用和不可改投的路径。版本 1 仅指已提交的分段记录。
CREATE TABLE __nowui_message (
    task uuid NOT NULL,
    position integer NOT NULL CHECK (position BETWEEN 1 AND 4096),
    audit uuid NOT NULL,
    item uuid NOT NULL,
    version integer NOT NULL DEFAULT 1 CHECK (version=1),
    consumer uuid NOT NULL,
    purpose uuid NOT NULL,
    destination uuid NOT NULL,
    target uuid NOT NULL,
    binding uuid NOT NULL,
    registered_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    generation bigint NOT NULL DEFAULT 0 CHECK (generation >= 0),
    holder uuid,
    until_at timestamptz,
    failure integer CHECK (failure BETWEEN 1 AND 65535),
    completed_at timestamptz,
    PRIMARY KEY (task,position,consumer),
    UNIQUE (consumer,task,item),
    CHECK ((holder IS NULL) = (until_at IS NULL)),
    CHECK (num_nonnulls(holder,failure,completed_at) <= 1)
);
CREATE INDEX __nowui_pending ON __nowui_message(consumer,registered_at,task,position)
    WHERE completed_at IS NULL AND failure IS NULL;

-- 本地消费效果即此记录。版本、位置、投递次数均不增加效果资格。
CREATE TABLE __nowui_message_effect (
    task uuid NOT NULL,
    item uuid NOT NULL,
    purpose uuid NOT NULL,
    target uuid NOT NULL,
    generation bigint NOT NULL CHECK (generation>0),
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (task,item,purpose,target)
);
GRANT SELECT, INSERT(task,position,item,audit,consumer,purpose,destination,target,binding),
    UPDATE(generation,holder,until_at,failure,completed_at) ON __nowui_message TO {role};
GRANT SELECT, INSERT(task,item,purpose,target,generation) ON __nowui_message_effect TO {role};
