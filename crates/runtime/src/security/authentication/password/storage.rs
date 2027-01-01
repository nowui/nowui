//! 盐和验证值只在受控存储适配器与计算提供方之间传递。
use super::{Cost, Credential, Identity, Passwords, RecordVersion, Scope};
use crate::api::Error;
use tokio_postgres::Transaction;
use uuid::Uuid;
use zeroize::Zeroizing;

type Result<T> = std::result::Result<T, Error>;

pub(crate) async fn insert(
    tx: &Transaction<'_>,
    seeds: &[crate::api::password_login::Seed],
) -> Result<()> {
    let mut accounts = Vec::new();
    let mut subjects = Vec::new();
    let mut revisions = Vec::new();
    let mut generations = Vec::new();
    let mut purposes = Vec::new();
    let mut memory = Vec::new();
    let mut passes = Vec::new();
    let mut salts = Vec::new();
    let mut verifiers = Vec::new();
    for seed in seeds {
        let row = &seed.credential;
        let m = row.material.as_ref().ok_or(Error::Protection)?;
        accounts.push(seed.account_revision);
        subjects.push(row.identity.subject);
        revisions.push(row.revision);
        generations.push(m.generation);
        purposes.push(m.purpose_version as i16);
        memory.push(m.cost.memory_kib as i32);
        passes.push(m.cost.passes as i32);
        salts.push(m.salt.as_slice());
        verifiers.push(m.tag.as_slice());
    }
    let n = tx
        .execute(
            "INSERT INTO password_account
         (account,subject,revision,generation,purpose,memory_kib,passes,salt,verifier)
         SELECT * FROM unnest($1::uuid[],$2::uuid[],$3::uuid[],$4::uuid[],
           $5::smallint[],$6::integer[],$7::integer[],$8::bytea[],$9::bytea[])",
            &[
                &accounts,
                &subjects,
                &revisions,
                &generations,
                &purposes,
                &memory,
                &passes,
                &salts,
                &verifiers,
            ],
        )
        .await?;
    if n != seeds.len() as u64 {
        return Err(Error::Protection);
    }
    Ok(())
}

pub(crate) async fn lock(
    tx: &Transaction<'_>,
    account: Uuid,
    scope: Scope,
    pool: &Passwords,
    limit: u16,
) -> Result<Option<Credential>> {
    let Some(row) = tx
        .query_opt(
            "SELECT subject,revision,generation,purpose,memory_kib,passes,salt,verifier,failures
             FROM password_account WHERE account=$1 FOR UPDATE",
            &[&account],
        )
        .await?
    else {
        return Ok(None);
    };
    if row.try_get::<_, i32>(8)? >= i32::from(limit) {
        return Err(Error::Forbidden);
    }
    let v = RecordVersion {
        identity: Identity {
            scope,
            subject: row.try_get(0)?,
        },
        revision: row.try_get(1)?,
        generation: row.try_get(2)?,
        purpose_version: row.try_get::<_, i16>(3)? as u16,
        cost: Cost {
            memory_kib: row.try_get::<_, i32>(4)? as u32,
            passes: row.try_get::<_, i32>(5)? as u32,
        },
    };
    let salt = row
        .try_get::<_, &[u8]>(6)?
        .try_into()
        .map_err(|_| Error::Protection)?;
    let tag = Zeroizing::new(
        row.try_get::<_, &[u8]>(7)?
            .try_into()
            .map_err(|_| Error::Protection)?,
    );
    // 受理时从锁内行建立快照。裁决时由调用方另核受理版本与整份材料。
    pool.decode(v, salt, tag)
        .map(Some)
        .map_err(|_| Error::Protection)
}

pub(crate) async fn upgrade(
    tx: &Transaction<'_>,
    account: Uuid,
    old: RecordVersion,
    row: &Credential,
) -> Result<()> {
    let m = row.material.as_ref().ok_or(Error::Protection)?;
    if old.generation == m.generation {
        return Ok(());
    }
    let n = tx
        .execute(
            "UPDATE password_account SET generation=$1,memory_kib=$2,passes=$3,salt=$4,verifier=$5
             WHERE account=$6 AND subject=$7 AND revision=$8 AND generation=$9",
            &[
                &m.generation,
                &(m.cost.memory_kib as i32),
                &(m.cost.passes as i32),
                &m.salt.as_slice(),
                &m.tag.as_slice(),
                &account,
                &old.identity.subject,
                &old.revision,
                &old.generation,
            ],
        )
        .await?;
    if n != 1 {
        return Err(Error::Forbidden);
    }
    Ok(())
}
