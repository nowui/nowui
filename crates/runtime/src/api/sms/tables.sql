-- 每个隔离装配只绑定一个认证域和一种用途。登录目标只保留 IAM 内部引用。
CREATE TABLE login_binding (
    target uuid PRIMARY KEY,
    subject uuid NOT NULL UNIQUE,
    revision uuid NOT NULL UNIQUE,
    active uuid,
    issued_at timestamptz,
    requests integer NOT NULL DEFAULT 0 CHECK (requests >= 0),
    admitted integer NOT NULL DEFAULT 0 CHECK (admitted >= 0),
    failures integer NOT NULL DEFAULT 0 CHECK (failures BETWEEN 0 AND admitted)
);

-- 验证申请和待发送依据是同一行。material 仅定位受保护的限时材料。
CREATE TABLE login_delivery (
    verification uuid PRIMARY KEY,
    request uuid NOT NULL UNIQUE,
    target uuid NOT NULL,
    subject uuid NOT NULL,
    revision uuid NOT NULL,
    material uuid NOT NULL UNIQUE,
    expires_at timestamptz NOT NULL,
    provider uuid NOT NULL,
    binding uuid NOT NULL,
    template uuid NOT NULL,
    delivery_attempt uuid UNIQUE,
    reserved_at timestamptz,
    status text CHECK (status IN ('accepted','delivered','failed')),
    CHECK ((delivery_attempt IS NULL) = (reserved_at IS NULL)),
    CHECK (delivery_attempt IS NOT NULL OR status IS NULL)
);

-- 只保留原协议事件身份、内容摘要和结论。请求核验由受信入口逐次记录。
CREATE TABLE login_delivery_event (
    provider uuid NOT NULL,
    event uuid NOT NULL,
    attempt uuid NOT NULL,
    digest bytea NOT NULL CHECK (octet_length(digest)=32),
    status text NOT NULL CHECK (status IN ('accepted','delivered','failed')),
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY(provider,event)
);

-- 受理时固定动作、设备、原证明和处理方。只允许待裁决变为终态。
CREATE TABLE login_attempt (
    attempt uuid PRIMARY KEY,
    action uuid NOT NULL UNIQUE,
    verification uuid NOT NULL,
    device uuid NOT NULL,
    proof uuid NOT NULL,
    owner uuid NOT NULL,
    expires_at timestamptz NOT NULL,
    accepted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    decided_at timestamptz,
    matched boolean,
    CHECK ((decided_at IS NULL) = (matched IS NULL))
);

-- 同一申请至多签发一次。代次只能由受信端用于独立接管核对。
CREATE TABLE login_session (
    verification uuid PRIMARY KEY,
    attempt uuid NOT NULL UNIQUE,
    family uuid NOT NULL UNIQUE,
    generation uuid NOT NULL UNIQUE,
    expires_at timestamptz NOT NULL,
    active_until timestamptz CHECK(active_until <= expires_at),
    revoked boolean NOT NULL DEFAULT false
);
GRANT SELECT ON login_binding, login_delivery, login_attempt, login_session TO {role};
GRANT UPDATE (active, issued_at, requests, admitted, failures) ON login_binding TO {role};
GRANT INSERT ON login_attempt TO {role};
GRANT INSERT (verification,request,target,subject,revision,material,expires_at,provider,binding,template),
      UPDATE (delivery_attempt,reserved_at,status) ON login_delivery TO {role};
GRANT SELECT, INSERT (provider,event,attempt,digest,status) ON login_delivery_event TO {role};
GRANT INSERT (verification, attempt, family, generation, expires_at),
      UPDATE (generation, active_until, revoked) ON login_session TO {role};
GRANT UPDATE (decided_at, matched) ON login_attempt TO {role};
