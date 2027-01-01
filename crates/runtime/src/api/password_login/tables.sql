-- 每个独立模式只绑定一个应用及认证域。账号修订由受信来源解析，不接收账号原文。
CREATE TABLE password_account (
    account uuid PRIMARY KEY,
    subject uuid NOT NULL UNIQUE,
    revision uuid NOT NULL UNIQUE,
    generation uuid NOT NULL UNIQUE,
    purpose smallint NOT NULL CHECK (purpose=1),
    memory_kib integer NOT NULL,
    passes integer NOT NULL,
    salt bytea NOT NULL CHECK (octet_length(salt)=16),
    verifier bytea NOT NULL CHECK (octet_length(verifier)=32),
    admitted integer NOT NULL DEFAULT 0 CHECK (admitted>=0),
    failures integer NOT NULL DEFAULT 0 CHECK (failures BETWEEN 0 AND admitted)
);

CREATE TABLE password_device (
    device uuid PRIMARY KEY,
    latest uuid NOT NULL,
    admitted integer NOT NULL CHECK (admitted>0),
    failures integer NOT NULL DEFAULT 0 CHECK (failures BETWEEN 0 AND admitted)
);

CREATE TABLE password_attempt (
    attempt uuid PRIMARY KEY,
    action uuid NOT NULL UNIQUE,
    device uuid NOT NULL,
    proof uuid NOT NULL,
    account uuid NOT NULL,
    revision uuid,
    generation uuid,
    owner uuid NOT NULL,
    expires_at timestamptz NOT NULL,
    accepted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    decided_at timestamptz,
    matched boolean,
    CHECK ((revision IS NULL) = (generation IS NULL)),
    CHECK (matched IS NOT TRUE OR revision IS NOT NULL),
    CHECK ((decided_at IS NULL) = (matched IS NULL))
);

CREATE TABLE password_session (
    attempt uuid PRIMARY KEY,
    subject uuid NOT NULL,
    revision uuid NOT NULL,
    family uuid NOT NULL UNIQUE,
    generation uuid NOT NULL UNIQUE,
    expires_at timestamptz NOT NULL,
    active_until timestamptz CHECK(active_until <= expires_at),
    revoked boolean NOT NULL DEFAULT false
);

GRANT SELECT ON password_account, password_device, password_attempt, password_session TO {role};
GRANT UPDATE (generation, memory_kib, passes, salt, verifier, admitted, failures) ON password_account TO {role};
GRANT INSERT (device, latest, admitted), UPDATE (latest, admitted, failures) ON password_device TO {role};
GRANT INSERT (attempt, action, device, proof, account, revision, generation, owner, expires_at),
      UPDATE (decided_at, matched) ON password_attempt TO {role};
GRANT INSERT (attempt, subject, revision, family, generation, expires_at),
      UPDATE (generation, active_until, revoked) ON password_session TO {role};
