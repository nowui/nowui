//! 表头确定列数，每行只写一个原键和对应的格文。原文按次内联，不占局部字符串表。
use super::*;

pub(super) const TABLE: u8 = 54;
const HEADER: u8 = 55;
const LINE: u8 = 56;
const CELL: u8 = 57;

fn valid_text(tag: u8, value: &str) -> bool {
    !value.contains('\0') && (tag != HEADER || state::has_label(value))
}

impl Writer<'_> {
    pub(super) fn table(&mut self, table: &Table) -> Result<()> {
        self.op(TABLE, table.reference)?;
        let columns = table.columns.len();
        let rows = table.rows.len();
        if columns == 0 || rows == 0 {
            return Err(self.fail(E::Instruction));
        }
        self.count(columns)?;
        self.count(rows)?;
        if columns + rows * (columns + 1) > MAX.nodes - self.refs.len() {
            return Err(self.fail(E::Budget));
        }
        let mut remaining = MAX.text_bytes;
        for header in &table.columns {
            self.table_text(HEADER, header, &mut remaining)?;
        }
        let mut keys = Vec::with_capacity(rows);
        for row in &table.rows {
            self.op(LINE, row.reference)?;
            if row.cells.len() != columns {
                return Err(self.fail(E::Instruction));
            }
            self.inline(&row.key, &mut remaining)?;
            if !list::insert_key(&mut keys, &row.key) {
                return Err(self.fail(E::Encoding));
            }
            for cell in &row.cells {
                self.table_text(CELL, cell, &mut remaining)?;
            }
        }
        Ok(())
    }

    fn table_text(&mut self, tag: u8, text: &Text, remaining: &mut usize) -> Result<()> {
        self.op(tag, text.reference)?;
        self.inline(&text.value, remaining)?;
        if !valid_text(tag, &text.value) {
            return Err(self.fail(E::Encoding));
        }
        Ok(())
    }
}

impl<'a> Reader<'a> {
    pub(super) fn table(
        &mut self,
        host: &Host,
        required: &mut Capabilities,
        view: Option<&mut Option<View<'a>>>,
    ) -> Result<usize> {
        self.require(
            &mut required.table,
            host.capabilities.table
                && matches!(host.target, Target::MacOs | Target::Windows | Target::Linux),
        )?;
        if !self.strings.is_empty() {
            return Err(self.fail(E::Encoding));
        }
        let reference = self.reference;
        let width = self.count()?;
        let count = self.count()?;
        if width == 0 || count == 0 || width + count * (width + 1) != self.refs.len() {
            return Err(self.fail(E::Instruction));
        }
        let scratch = self.scratch(host, count)?;
        let mut remaining = host.limits.text_bytes.min(MAX.text_bytes);
        let open = view.is_some();
        let mut columns = self.buffer(if open { width } else { 0 })?;
        for _ in 0..width {
            let reference = self.expect(HEADER)?;
            self.require(&mut required.text, host.capabilities.text)?;
            let value = self.utf8(&mut remaining)?;
            if !valid_text(HEADER, value) {
                return Err(self.fail(E::Encoding));
            }
            if open {
                columns.push(Label { reference, value });
            }
        }
        let mut keys = self.buffer(count)?;
        let mut rows = self.buffer(if open { count } else { 0 })?;
        for _ in 0..count {
            let reference = self.expect(LINE)?;
            let key = self.utf8(&mut remaining)?;
            if !list::insert_key(&mut keys, key) {
                return Err(self.fail(E::Encoding));
            }
            let mut cells = self.buffer(if open { width } else { 0 })?;
            for _ in 0..width {
                let reference = self.expect(CELL)?;
                let value = self.utf8(&mut remaining)?;
                if !valid_text(CELL, value) {
                    return Err(self.fail(E::Encoding));
                }
                if open {
                    cells.push(Label { reference, value });
                }
            }
            if open {
                rows.push(TableRow {
                    reference,
                    key,
                    cells,
                });
            }
        }
        if let Some(out) = view {
            *out = Some(View::Table(Table {
                reference,
                columns,
                rows,
            }));
        }
        Ok(scratch)
    }
}
