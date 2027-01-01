//! 仅供受信宿主读取已确认、受限大小的 XLSX。整件核齐才返回原格。
//! 行归属、映射、接收资格与写权需另核。读到数据不能证明创建成功。
mod package;
mod xml;

use crate::api::{MAX_REQUEST_BYTES, file::Version, input::MAX_ITEMS};
use nowui_ir::sheet::{Cell, Limits, Value};
use sha2::{Digest, Sha256};

/// metadata 是宿主独立审核的内容类型、根关系、工作簿、工作簿关系四个原件。
/// 只接受无外部关系、无样式、无日期设置的模板。工作表顺序与编号固定。
pub struct Template<'a> {
    pub version: Version,
    pub mapping_revision: &'a str,
    pub metadata: [&'a [u8]; 4],
    pub sheets: &'a [&'a str],
    pub budget: Budget,
}

/// grid 的行列号限制逐表生效，实格及文本额度跨表共用，含表头与共享文本的展开。
#[derive(Clone, Copy)]
pub struct Budget {
    pub archive: usize,
    pub part: usize,
    pub inflated: usize,
    pub strings: usize,
    pub events: usize,
    pub rows: usize,
    pub grid: Limits,
}

#[derive(Default, Debug, Clone, Copy)]
pub struct Progress {
    pub entries: usize,
    pub inflated: usize,
    pub strings: usize,
    pub events: usize,
    pub rows: usize,
    pub cells: usize,
    pub bytes: usize,
    pub sheets: usize,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Reason {
    Source,
    Integrity,
    Unsupported,
    Limit,
    Stopped,
}

#[derive(Debug)]
pub struct Failure<'a> {
    pub reason: Reason,
    pub sheet: Option<&'a str>,
    pub row: Option<u32>,
    pub column: Option<u32>,
    pub progress: Progress,
}

pub struct Workbook<'a> {
    pub version: Version,
    pub mapping_revision: &'a str,
    pub rows: Vec<DecodedRow<'a>>,
    pub progress: Progress,
}

pub struct DecodedRow<'a> {
    pub sheet: &'a str,
    pub number: u32,
    cells: Vec<(u32, Data)>,
}

enum Data {
    Inline(String),
    Shared(String),
    Number(String),
    Boolean(bool),
}

impl DecodedRow<'_> {
    pub fn cells(&self) -> impl ExactSizeIterator<Item = Cell<'_>> {
        self.cells.iter().map(|(column, data)| Cell {
            column: *column,
            value: match data {
                Data::Inline(s) => Value::Inline(s),
                Data::Shared(s) => Value::Shared(s),
                Data::Number(s) => Value::Number(s),
                Data::Boolean(b) => Value::Boolean(*b),
            },
        })
    }
}

type Check<T> = Result<T, Reason>;
struct Stream<'a, 'b> {
    budget: Budget,
    current: &'b dyn Fn(&Progress) -> bool,
    progress: Progress,
    sheet: Option<&'a str>,
    row: Option<u32>,
    column: Option<u32>,
}

impl Stream<'_, '_> {
    fn check(&self) -> Check<()> {
        if (self.current)(&self.progress) {
            Ok(())
        } else {
            Err(Reason::Stopped)
        }
    }
    fn charge(&mut self, n: usize) -> Check<()> {
        if n > self.budget.grid.bytes - self.progress.bytes {
            return Err(Reason::Limit);
        }
        self.progress.bytes += n;
        Ok(())
    }
}

/// source 取自 File 的实际读取凭据。current 同步核原版本、用途、映射和停止状态，
/// 不能阻塞。交付前再次核验，包括会带出原格位置的错误。
pub fn read<'a>(
    template: &Template<'a>,
    source: Version,
    bytes: &[u8],
    current: impl Fn(&Progress) -> bool,
) -> Result<Workbook<'a>, Failure<'a>> {
    let mut stream = Stream {
        budget: template.budget,
        current: &current,
        progress: Progress::default(),
        sheet: None,
        row: None,
        column: None,
    };
    let result = stream.check().and_then(|_| {
        if template.version != source
            || source.file.is_nil()
            || source.binding.is_nil()
            || source.version.is_nil()
            || template.mapping_revision.is_empty()
            || template.sheets.is_empty()
            || template.sheets.len() > MAX_ITEMS
            || template.sheets.iter().enumerate().any(|(i, s)| {
                s.is_empty()
                    || s.len() > 124
                    || template.sheets[..i]
                        .iter()
                        .any(|other| other.eq_ignore_ascii_case(s))
            })
        {
            return Err(Reason::Source);
        }
        if bytes.len() > template.budget.archive.min(MAX_REQUEST_BYTES) {
            return Err(Reason::Limit);
        }
        if source.length != bytes.len() as u64
            || source.digest != <[u8; 32]>::from(Sha256::digest(bytes))
        {
            return Err(Reason::Integrity);
        }
        package::decode(template, bytes, &mut stream)
    });
    stream
        .check()
        .and(result)
        .map(|rows| Workbook {
            version: source,
            mapping_revision: template.mapping_revision,
            rows,
            progress: stream.progress,
        })
        .map_err(|reason| {
            if reason == Reason::Stopped {
                stream.sheet = None;
                stream.row = None;
                stream.column = None;
            }
            Failure {
                reason,
                sheet: stream.sheet,
                row: stream.row,
                column: stream.column,
                progress: stream.progress,
            }
        })
}
