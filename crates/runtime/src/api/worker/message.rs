//! 每次安装只接一条直达路径。实际目标必须来自受信绑定，不能由消费端另行解析。
use super::*;

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Route {
    pub consumer: Uuid,
    pub purpose: Uuid,
    pub destination: Uuid,
    pub target: Uuid,
    pub binding: Uuid,
}

impl Route {
    pub(super) fn ids(self) -> [Uuid; 5] {
        [
            self.consumer,
            self.purpose,
            self.destination,
            self.target,
            self.binding,
        ]
    }
    pub(super) fn validate(self) -> Result<()> {
        if self.ids().iter().any(Uuid::is_nil) {
            return Err(Error::Plan);
        }
        Ok(())
    }

    pub(super) async fn emit(
        self,
        tx: &Transaction<'_>,
        ticket: &Ticket,
        results: &[Decision],
        audit: Uuid,
    ) -> Result<()> {
        let wanted = results.iter().filter(|d| d.rejection.is_none()).count();
        if wanted == 0 {
            return Ok(());
        }
        let count=tx.execute(
            "INSERT INTO __nowui_message(task,position,item,consumer,purpose,destination,target,binding)
             SELECT task,position,item,$5,$6,$7,$8,$9 FROM __nowui_task_record
             WHERE task=$1 AND position>$2 AND position<=$3 AND audit=$4 AND reason IS NULL",
            &[&ticket.identity.id,&ticket.through,&(ticket.through+results.len() as i32),&audit,
              &self.consumer,&self.purpose,&self.destination,&self.target,&self.binding]
        ).await?;
        if count != wanted as u64 {
            return Err(Error::Protection);
        }
        Ok(())
    }
}
