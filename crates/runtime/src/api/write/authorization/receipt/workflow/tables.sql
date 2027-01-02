-- 本次独立安装只接同一原根下的一个受信在办轮次。席位序和决定序彼此独立。
CREATE TABLE @schema.__nowui_round (
  entry uuid PRIMARY KEY, instance uuid UNIQUE NOT NULL, proposal jsonb NOT NULL,
  locked_by xid8, locked_attempt uuid, completed uuid,
  CHECK ((locked_by IS NULL)=(locked_attempt IS NULL)),
  CHECK (entry=(proposal->>'entry')::uuid AND instance=(proposal->>'instance')::uuid)
);
CREATE TABLE @schema.__nowui_seats (
  entry uuid NOT NULL, position int NOT NULL CHECK (position BETWEEN 0 AND 99),
  assignment jsonb NOT NULL, seat uuid NOT NULL, task uuid UNIQUE NOT NULL,
  PRIMARY KEY (entry,position), UNIQUE (entry,seat),
  CHECK (seat=(assignment->>'seat')::uuid AND task=(assignment->>'task')::uuid)
);
CREATE TABLE @schema.__nowui_votes (
  entry uuid NOT NULL, position int NOT NULL CHECK (position BETWEEN 0 AND 99),
  seat uuid NOT NULL, decision uuid UNIQUE NOT NULL, vote jsonb NOT NULL,
  original uuid[] UNIQUE, attempt uuid UNIQUE,
  PRIMARY KEY (entry,position), UNIQUE (entry,seat),
  CHECK ((original IS NULL)=(attempt IS NULL)),
  CHECK (seat=(vote->>'seat')::uuid AND decision=(vote->>'id')::uuid)
);
REVOKE ALL ON @schema.__nowui_round, @schema.__nowui_seats, @schema.__nowui_votes FROM PUBLIC, @writer;
