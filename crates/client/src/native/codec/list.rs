//! 固定列表和固定索引均独占一页，不使用局部字符串表。段与行各用一个引用，
//! 随后是两段原文（u16 字节长度和 UTF-8）。每个段头后紧跟自己的列表。
use super::*;

pub(super) const LIST: u8 = 20;
const LINE: u8 = 21;
pub(super) const INDEX_LIST: u8 = 33;
const SECTION: u8 = 34;

// 只排序临时键切片，引用与正文仍按原序读写。
pub(super) fn insert_key<'a>(keys: &mut Vec<&'a str>, key: &'a str) -> bool {
    if key.is_empty() {
        return false;
    }
    let Err(index) = keys.binary_search(&key) else {
        return false;
    };
    keys.insert(index, key);
    true
}

fn heading(value: &str, label: &str) -> bool {
    [value, label]
        .iter()
        .all(|s| s.chars().any(|c| !c.is_whitespace() && c != '\u{feff}'))
}

impl Writer<'_> {
    pub(super) fn list(&mut self, list: &List) -> Result<()> {
        self.op(LIST, list.reference)?;
        if list.rows.is_empty() {
            return Err(self.fail(E::Instruction));
        }
        let mut remaining = MAX.text_bytes;
        self.rows(&list.rows, &mut remaining)
    }

    pub(super) fn index_list(&mut self, index: &IndexList) -> Result<()> {
        self.op(INDEX_LIST, index.reference)?;
        let count = index.sections.len();
        if count == 0 {
            return Err(self.fail(E::Instruction));
        }
        if count > (MAX.nodes - self.refs.len()) / 2 {
            return Err(self.fail(E::Budget));
        }
        self.count(count)?;
        let mut remaining = MAX.text_bytes;
        let mut values = Vec::with_capacity(count);
        for part in &index.sections {
            self.op(SECTION, part.reference)?;
            self.pair(&part.value, &part.label, &mut remaining)?;
            if !heading(&part.value, &part.label) || !insert_key(&mut values, &part.value) {
                return Err(self.fail(E::Encoding));
            }
            self.op(LIST, part.list.reference)?;
            self.rows(&part.list.rows, &mut remaining)?;
        }
        Ok(())
    }

    fn rows(&mut self, rows: &[ListRow], remaining: &mut usize) -> Result<()> {
        if rows.len() > MAX.nodes - self.refs.len() {
            return Err(self.fail(E::Budget));
        }
        self.count(rows.len())?;
        let mut keys = Vec::with_capacity(rows.len());
        for row in rows {
            self.op(LINE, row.reference)?;
            if !insert_key(&mut keys, &row.key) {
                return Err(self.fail(E::Encoding));
            }
            self.pair(&row.key, &row.text, remaining)?;
        }
        Ok(())
    }

    pub(super) fn pair(&mut self, key: &str, text: &str, remaining: &mut usize) -> Result<()> {
        self.inline(key, remaining)?;
        self.inline(text, remaining)
    }

    pub(super) fn inline(&mut self, value: &str, remaining: &mut usize) -> Result<()> {
        *remaining = remaining
            .checked_sub(value.len())
            .ok_or_else(|| self.fail(E::Budget))?;
        self.code.extend((value.len() as u16).to_le_bytes());
        self.code.extend_from_slice(value.as_bytes());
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
        let n = self.count()?;
        if n == 0 || n != self.refs.len() {
            return Err(self.fail(E::Instruction));
        }
        let scratch = self.scratch(host, n)?;
        let mut remaining = host.limits.text_bytes.min(MAX.text_bytes);
        let list = self.rows(host, required, n, &mut remaining, view.is_some())?;
        if let Some(out) = view {
            *out = Some(View::List(list));
        }
        Ok(scratch)
    }

    pub(super) fn index_list(
        &mut self,
        host: &Host,
        required: &mut Capabilities,
        view: Option<&mut Option<View<'a>>>,
    ) -> Result<usize> {
        self.require(
            &mut required.index_list,
            host.target == Target::Ios && host.capabilities.index_list,
        )?;
        if !self.strings.is_empty() {
            return Err(self.fail(E::Encoding));
        }
        let reference = self.reference;
        let count = self.count()?;
        if count == 0 || count > self.refs.len() / 2 {
            return Err(self.fail(E::Instruction));
        }
        let mut remaining = host.limits.text_bytes.min(MAX.text_bytes);
        let mut scratch = self.scratch(host, count)?;
        let mut values = self.buffer(count)?;
        let mut sections = self.buffer(if view.is_some() { count } else { 0 })?;
        for _ in 0..count {
            let section = self.expect(SECTION)?;
            self.require(&mut required.text, host.capabilities.text)?;
            let value = self.utf8(&mut remaining)?;
            let label = self.utf8(&mut remaining)?;
            if !heading(value, label) || !insert_key(&mut values, value) {
                return Err(self.fail(E::Encoding));
            }
            self.expect(LIST)?;
            self.require(&mut required.list, host.capabilities.list)?;
            let n = self.count()?;
            if n > self.refs.len() {
                return Err(self.fail(E::Instruction));
            }
            // 段值一直留到末段。行键在本段结束时释放，整页只计同时存活的峰值。
            scratch = scratch.max(self.scratch(host, count + n)?);
            let list = self.rows(host, required, n, &mut remaining, view.is_some())?;
            if view.is_some() {
                sections.push(IndexSection {
                    reference: section,
                    value,
                    label,
                    list,
                });
            }
        }
        if let Some(out) = view {
            *out = Some(View::IndexList(IndexList {
                reference,
                sections,
            }));
        }
        Ok(scratch)
    }

    pub(super) fn scratch(&self, host: &Host, keys: usize) -> Result<usize> {
        let bytes = keys * size_of::<&str>();
        if bytes > host.limits.scratch_bytes.min(MAX.scratch_bytes) {
            return Err(self.fail(E::Budget));
        }
        Ok(bytes)
    }

    pub(super) fn buffer<T>(&self, count: usize) -> Result<Vec<T>> {
        let mut items = Vec::new();
        items
            .try_reserve_exact(count)
            .map_err(|_| self.fail(E::Budget))?;
        Ok(items)
    }

    fn rows(
        &mut self,
        host: &Host,
        required: &mut Capabilities,
        n: usize,
        remaining: &mut usize,
        open: bool,
    ) -> Result<List<&'a str>> {
        let reference = self.reference;
        let mut keys = self.buffer(n)?;
        let mut rows = self.buffer(if open { n } else { 0 })?;
        for _ in 0..n {
            let reference = self.expect(LINE)?;
            self.require(&mut required.text, host.capabilities.text)?;
            let key = self.utf8(remaining)?;
            if !insert_key(&mut keys, key) {
                return Err(self.fail(E::Encoding));
            }
            let text = self.utf8(remaining)?;
            if open {
                rows.push(ListRow {
                    reference,
                    key,
                    text,
                });
            }
        }
        Ok(List { reference, rows })
    }
}
