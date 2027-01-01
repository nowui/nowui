//! 固定列表独占一页，局部字符串表必须为空。每行只有一个引用，
//! 随后按原序分别写键和正文的 u16 字节长度与 UTF-8，不合并同文行。
use super::*;

pub(super) const LIST: u8 = 20;
const LINE: u8 = 21;

// 只排序临时键切片，行引用与正文仍按输入顺序读写。
fn insert_key<'a>(keys: &mut Vec<&'a str>, key: &'a str) -> bool {
    if key.is_empty() {
        return false;
    }
    let Err(index) = keys.binary_search(&key) else {
        return false;
    };
    keys.insert(index, key);
    true
}

impl Writer<'_> {
    pub(super) fn list(&mut self, list: &List) -> Result<()> {
        self.op(LIST, list.reference)?;
        if list.rows.is_empty() {
            return Err(self.fail(E::Instruction));
        }
        if list.rows.len() > MAX.nodes - self.refs.len() {
            return Err(self.fail(E::Budget));
        }
        self.count(list.rows.len())?;
        let mut remaining = MAX.text_bytes;
        let mut keys = Vec::with_capacity(list.rows.len());
        for row in &list.rows {
            self.op(LINE, row.reference)?;
            if !insert_key(&mut keys, &row.key) {
                return Err(self.fail(E::Encoding));
            }
            for value in [&row.key, &row.text] {
                remaining = remaining
                    .checked_sub(value.len())
                    .ok_or_else(|| self.fail(E::Budget))?;
                self.code.extend((value.len() as u16).to_le_bytes());
                self.code.extend_from_slice(value.as_bytes());
            }
        }
        Ok(())
    }
}

impl<'a> Reader<'a> {
    pub(super) fn list(
        &mut self,
        host: &Host,
        required: &mut Capabilities,
        view: Option<&mut Option<View<'a>>>,
    ) -> Result<usize> {
        self.require(&mut required.list, host.capabilities.list)?;
        if !self.strings.is_empty() {
            return Err(self.fail(E::Encoding));
        }
        let reference = self.reference;
        let n = self.count()?;
        if n == 0 || n != self.refs.len() {
            return Err(self.fail(E::Instruction));
        }
        // 节点预算已核。只暂存键切片做精确查重，打开指定页时才分配结果。
        let scratch = n * size_of::<&str>();
        if scratch > host.limits.scratch_bytes.min(MAX.scratch_bytes) {
            return Err(self.fail(E::Budget));
        }
        let mut keys = Vec::new();
        keys.try_reserve_exact(n)
            .map_err(|_| self.fail(E::Budget))?;
        let mut rows = Vec::new();
        if view.is_some() {
            rows.try_reserve_exact(n)
                .map_err(|_| self.fail(E::Budget))?;
        }
        let mut remaining = host.limits.text_bytes.min(MAX.text_bytes);
        for _ in 0..n {
            self.expect(LINE)?;
            self.require(&mut required.text, host.capabilities.text)?;
            let key = self.utf8(&mut remaining)?;
            if !insert_key(&mut keys, key) {
                return Err(self.fail(E::Encoding));
            }
            let text = self.utf8(&mut remaining)?;
            if view.is_some() {
                rows.push(ListRow {
                    reference: self.reference,
                    key,
                    text,
                });
            }
        }
        if let Some(out) = view {
            *out = Some(View::List(List { reference, rows }));
        }
        Ok(scratch)
    }
}
