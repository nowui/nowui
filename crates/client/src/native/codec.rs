use super::*;
mod choice;
mod fixed_tree;
mod image;
mod list;
mod state;
mod table;
mod tree;
use Reason as E;
use tree::{COLUMN, ROW, WRAP};
type Result<T> = std::result::Result<T, Failure>;

// 小端。版本、字符串数、字符串字节数、下标与重复次数为 u16，引用为 u32。
// 每个指令以一字节标签和原引用起始。局部字符串按首次使用次序编号。
const PAGE: u8 = 1;
const CONTENT: u8 = 2;
const TEXT: u8 = 3;
const BUTTON: u8 = 4;
const DISABLED: u8 = 5;
const LOADING: u8 = 6;
const NAVIGATE: u8 = 7;
const ARGUMENT: u8 = 8;
const READ: u8 = 9;
const PARAMETER: u8 = 10;
const LABEL: u8 = 28;
const STACK: u8 = 38;

fn charge(remaining: &mut usize, value: &str) -> std::result::Result<(), E> {
    *remaining = remaining.checked_sub(value.len()).ok_or(E::Budget)?;
    if value.contains('\0') {
        return Err(E::Encoding);
    }
    Ok(())
}

#[derive(Default)]
struct Writer<'a> {
    strings: Vec<&'a str>,
    text_bytes: usize,
    refs: Vec<u32>,
    code: Vec<u8>,
}
impl<'a> Writer<'a> {
    fn fail(&self, reason: E) -> Failure {
        Failure {
            reason,
            page: 0,
            reference: self.refs.last().copied(),
        }
    }
    fn op(&mut self, tag: u8, reference: u32) -> Result<()> {
        if self.refs.len() >= MAX.nodes {
            return Err(self.fail(E::Budget));
        }
        if reference == 0 || self.refs.contains(&reference) {
            return Err(Failure {
                reason: E::Reference,
                page: 0,
                reference: Some(reference),
            });
        }
        self.refs.push(reference);
        self.code.push(tag);
        self.code.extend(reference.to_le_bytes());
        Ok(())
    }
    fn count(&mut self, len: usize) -> Result<()> {
        if len > MAX.nodes {
            return Err(self.fail(E::Budget));
        }
        self.code.extend((len as u16).to_le_bytes());
        Ok(())
    }
    fn string(&mut self, s: &'a str, empty: bool) -> Result<()> {
        if s.len() > MAX.text_bytes {
            return Err(self.fail(E::Budget));
        }
        if !empty && s.trim().is_empty() {
            return Err(self.fail(E::Encoding));
        }
        let index = if let Some(i) = self.strings.iter().position(|&item| item == s) {
            i
        } else {
            self.text_bytes += s.len();
            if self.text_bytes > MAX.text_bytes || self.strings.len() == MAX.strings {
                return Err(self.fail(E::Budget));
            }
            self.strings.push(s);
            self.strings.len() - 1
        };
        self.code.extend((index as u16).to_le_bytes());
        Ok(())
    }
    fn finish(self) -> Result<Vec<u8>> {
        let size = 4 + self.strings.len() * 2 + self.text_bytes + self.code.len();
        if size > MAX.page_bytes {
            return Err(self.fail(E::Size));
        }
        let mut bytes = Vec::with_capacity(size);
        bytes.extend(VERSION.to_le_bytes());
        bytes.extend((self.strings.len() as u16).to_le_bytes());
        for s in self.strings {
            bytes.extend((s.len() as u16).to_le_bytes());
            bytes.extend(s.as_bytes())
        }
        bytes.extend(self.code);
        Ok(bytes)
    }
}

/// 单页编码。完整指向和宿主能力仍须在整份候选上核对。
pub fn encode(page: &Page) -> Result<Vec<u8>> {
    let mut w = Writer::default();
    w.op(PAGE, page.page)?;
    w.op(CONTENT, page.content)?;
    match &page.body {
        Body::Icon(icon) => {
            w.count(1)?;
            w.icon(icon)?;
        }
        Body::Image(image) => {
            w.count(1)?;
            let mut remaining = MAX.text_bytes;
            w.image(image, &mut remaining)?;
        }
        Body::Stack {
            reference,
            image,
            text,
        } => {
            w.count(1)?;
            w.op(STACK, *reference)?;
            w.count(2)?;
            let mut remaining = MAX.text_bytes;
            w.image(image, &mut remaining)?;
            if !matches!(image.access, ImageAccess::Decorative { .. }) {
                return Err(w.fail(E::Instruction));
            }
            w.op(TEXT, text.reference)?;
            charge(&mut remaining, &text.value).map_err(|e| w.fail(e))?;
            w.string(&text.value, false)?;
        }
        Body::List(list) => {
            w.count(1)?;
            w.list(list)?;
        }
        Body::Table(table) => {
            w.count(1)?;
            w.table(table)?;
        }
        Body::Tree(tree) => {
            w.count(1)?;
            w.fixed_tree(tree)?;
        }
        Body::IndexList(index) => {
            w.count(1)?;
            w.index_list(index)?;
        }
        Body::State(state) => {
            w.count(1)?;
            w.state(state)?;
        }
        Body::RouteWait(route) => {
            w.count(1)?;
            w.route_wait(route)?;
        }
        Body::RouteFinish(route) => {
            w.count(1)?;
            w.route_finish(route)?;
        }
        Body::Dialog(dialog) => {
            w.count(1)?;
            w.dialog(dialog)?;
        }
        Body::Input(input) => {
            w.count(1)?;
            w.input(input)?;
        }
        Body::TextForm(form) => {
            w.count(1)?;
            w.text_form(form)?;
        }
        Body::SwitchForm(form) => {
            w.count(1)?;
            w.switch_form(form)?;
        }
        Body::NumberInput(input) => {
            w.count(1)?;
            w.number_input(input)?;
        }
        Body::PickerInput(input) => {
            w.count(1)?;
            w.picker_input(input)?;
        }
        Body::SwitchInput(input) => {
            w.count(1)?;
            w.switch_input(input)?;
        }
        Body::ChoiceInput(input) => {
            w.count(1)?;
            w.choice_input(input)?;
        }
        Body::Layout(root) => {
            w.count(1)?;
            w.layout(root)?;
        }
        Body::Texts(items) => {
            if items.is_empty() {
                return Err(w.fail(E::Instruction));
            }
            w.count(items.len())?;
            for t in items {
                w.op(TEXT, t.reference)?;
                w.string(&t.value, false)?;
            }
        }
        Body::Button(b) => {
            w.count(1)?;
            w.op(BUTTON, b.reference)?;
            w.string(&b.value, false)?;
            w.count(b.options.len())?;
            let mut flags = [false; 2];
            for s in &b.options {
                let index = match s.property {
                    Property::Disabled => 0,
                    Property::Loading => 1,
                };
                w.op([DISABLED, LOADING][index], s.reference)?;
                flags[index] = s.value;
                w.code.push(s.value.into());
            }
            if flags != [b.disabled, b.loading] {
                return Err(w.fail(E::Options));
            }
            w.code.extend(flags.map(u8::from));
            w.op(NAVIGATE, b.navigation)?;
            if b.target == 0 || w.refs.contains(&b.target) || b.target == b.argument {
                return Err(w.fail(E::Navigation));
            }
            w.code.extend(b.target.to_le_bytes());
            w.op(ARGUMENT, b.argument)?;
            w.string(&b.name, false)?;
            w.string(&b.argument_value, true)?;
        }
        Body::Parameter {
            reference,
            parameter,
            name,
        } => {
            w.count(1)?;
            w.op(READ, *reference)?;
            w.op(PARAMETER, *parameter)?;
            w.string(name, false)?;
        }
    }
    w.finish()
}

// 只有第一块能指定下一块的形状。两种导航不能按相同参数名互换目标。
enum Destination<'a> {
    Plain(&'a str),
    Result { parameter: &'a str, field: &'a str },
}

struct Reader<'a> {
    input: &'a [u8],
    refs: &'a [u32],
    page: usize,
    reference: u32,
    strings: Vec<&'a str>,
    used: usize,
}
impl<'a> Reader<'a> {
    fn fail(&self, reason: E) -> Failure {
        Failure {
            reason,
            page: self.page,
            reference: Some(self.reference),
        }
    }
    fn take(&mut self, n: usize) -> Result<&'a [u8]> {
        let (head, tail) = self
            .input
            .split_at_checked(n)
            .ok_or_else(|| self.fail(E::Size))?;
        self.input = tail;
        Ok(head)
    }
    fn byte(&mut self) -> Result<u8> {
        Ok(self.take(1)?[0])
    }
    fn count(&mut self) -> Result<usize> {
        Ok(u16::from_le_bytes(self.take(2)?.try_into().unwrap()) as usize)
    }
    fn id(&mut self) -> Result<u32> {
        Ok(u32::from_le_bytes(self.take(4)?.try_into().unwrap()))
    }
    fn flag(&mut self) -> Result<bool> {
        match self.byte()? {
            0 => Ok(false),
            1 => Ok(true),
            _ => Err(self.fail(E::Options)),
        }
    }
    fn string_table(&mut self, b: Limits) -> Result<usize> {
        if self.count()? != VERSION as usize {
            return Err(self.fail(E::Version));
        }
        let n = self.count()?;
        let scratch = n * size_of::<&str>();
        if n > MAX.strings.min(b.strings) || scratch > MAX.scratch_bytes.min(b.scratch_bytes) {
            return Err(self.fail(E::Budget));
        }
        self.strings
            .try_reserve_exact(n)
            .map_err(|_| self.fail(E::Budget))?;
        let mut remaining = b.text_bytes.min(MAX.text_bytes);
        for _ in 0..n {
            let text = self.utf8(&mut remaining)?;
            if self.strings.contains(&text) {
                return Err(self.fail(E::Encoding));
            }
            self.strings.push(text);
        }
        Ok(scratch)
    }
    fn utf8(&mut self, remaining: &mut usize) -> Result<&'a str> {
        let len = self.count()?;
        *remaining = remaining
            .checked_sub(len)
            .ok_or_else(|| self.fail(E::Budget))?;
        std::str::from_utf8(self.take(len)?).map_err(|_| self.fail(E::Encoding))
    }
    fn string(&mut self, empty: bool) -> Result<&'a str> {
        let index = self.count()?;
        let s = *self
            .strings
            .get(index)
            .ok_or_else(|| self.fail(E::Encoding))?;
        if index > self.used || (!empty && s.trim().is_empty()) {
            return Err(self.fail(E::Encoding));
        }
        if index == self.used {
            self.used += 1
        }
        Ok(s)
    }
    fn op(&mut self) -> Result<u8> {
        // 诊断只回指清单中的预期位置，绝不采信待检查的引用号。
        let (&expected, tail) = self
            .refs
            .split_first()
            .ok_or_else(|| self.fail(E::Reference))?;
        self.reference = expected;
        let tag = self.byte()?;
        if self.id()? != expected {
            return Err(self.fail(E::Reference));
        }
        self.refs = tail;
        Ok(tag)
    }
    fn expect(&mut self, tag: u8) -> Result<u32> {
        if self.op()? != tag {
            return Err(self.fail(E::Instruction));
        }
        Ok(self.reference)
    }
    fn require(&self, used: &mut bool, available: bool) -> Result<()> {
        *used = true;
        if available {
            Ok(())
        } else {
            Err(self.fail(E::Capability))
        }
    }
    fn body(
        &mut self,
        host: &Host,
        next: Option<u32>,
        destination: Option<Destination<'_>>,
        stats: &mut Verified,
        view: Option<&mut Option<View<'a>>>,
    ) -> Result<(Option<Destination<'a>>, usize)> {
        let cap = host.capabilities;
        let required = &mut stats.required;
        self.expect(PAGE)?;
        self.expect(CONTENT)?;
        self.require(&mut required.content, cap.content)?;
        let n = self.count()?;
        if n == 0 || n > self.refs.len() {
            return Err(self.fail(E::Instruction));
        }
        let (link, depth) = match self.op()? {
            image::ICON if n == 1 && self.page == 0 && next.is_none() => {
                self.require(&mut required.icon, cap.icon)?;
                let icon = self.icon(host.limits)?;
                if let Some(out) = view {
                    *out = Some(View::Icon(Box::new(icon)));
                }
                (None, 3)
            }
            image::IMAGE if n == 1 && self.page == 0 && next.is_none() => {
                self.require(&mut required.image, cap.image)?;
                let mut remaining = host.limits.text_bytes.min(MAX.text_bytes);
                let image = self.image(&mut remaining)?;
                if let Some(out) = view {
                    *out = Some(View::Image(Box::new(image)));
                }
                (None, 3)
            }
            STACK if n == 1 && self.page == 0 && next.is_none() => {
                self.require(&mut required.stack, cap.stack)?;
                let reference = self.reference;
                if self.count()? != 2 {
                    return Err(self.fail(E::Instruction));
                }
                self.expect(image::IMAGE)?;
                self.require(&mut required.image, cap.image)?;
                // 成员与正文共用同一份字节预算，复用表项时也按实际使用计费。
                let mut remaining = host.limits.text_bytes.min(MAX.text_bytes);
                let image = self.image(&mut remaining)?;
                if !matches!(image.access, ImageAccess::Decorative { .. }) {
                    return Err(self.fail(E::Instruction));
                }
                let site = self.expect(TEXT)?;
                self.require(&mut required.text, cap.text)?;
                let value = self.string(false)?;
                charge(&mut remaining, value).map_err(|e| self.fail(e))?;
                if let Some(out) = view {
                    *out = Some(View::Stack {
                        reference,
                        image: Box::new(image),
                        text: Label {
                            reference: site,
                            value,
                        },
                    });
                }
                (None, 4)
            }
            list::LIST if n == 1 && next.is_none() && destination.is_none() => {
                let scratch = self.list(host, required, view)?;
                stats.scratch_bytes = stats.scratch_bytes.max(scratch);
                (None, 3)
            }
            table::TABLE if n == 1 && self.page == 0 && next.is_none() => {
                let scratch = self.table(host, required, view)?;
                stats.scratch_bytes = stats.scratch_bytes.max(scratch);
                (None, 4)
            }
            fixed_tree::TREE if n == 1 && self.page == 0 && next.is_none() => {
                let (scratch, depth) = self.fixed_tree(host, required, view)?;
                stats.scratch_bytes = stats.scratch_bytes.max(scratch);
                (None, depth)
            }
            list::INDEX_LIST if n == 1 && self.page == 0 && next.is_none() => {
                let scratch = self.index_list(host, required, view)?;
                stats.scratch_bytes = stats.scratch_bytes.max(scratch);
                (None, 5)
            }
            state::STATE if n == 1 && next.is_some() && destination.is_none() => {
                let route = self.route_wait(host, required, next)?;
                let link = Destination::Result {
                    parameter: route.argument.value,
                    field: route.result_read.value,
                };
                if let Some(out) = view {
                    *out = Some(View::RouteWait(route));
                }
                (Some(link), 5)
            }
            PARAMETER if n == 1 && next.is_none() => {
                let Some(Destination::Result { parameter, field }) = destination else {
                    return Err(self.fail(E::Navigation));
                };
                let route = self.route_finish(host, parameter, field)?;
                if let Some(out) = view {
                    *out = Some(View::RouteFinish(route));
                }
                (None, 5)
            }
            state::STATE if n == 1 && next.is_none() && destination.is_none() => {
                self.require(&mut required.state, cap.state)?;
                let mut depth = 4;
                if self.input.first() == Some(&choice::INITIAL) {
                    let scratch = self.choice_input(host, required, view)?;
                    stats.scratch_bytes = stats.scratch_bytes.max(scratch);
                } else {
                    let state = self.state(host, required)?;
                    depth = match &state {
                        View::TextForm(form) => 5 + usize::from(form.submitter.is_some()),
                        View::SwitchForm(_) => 6,
                        _ => 4,
                    };
                    if let Some(out) = view {
                        *out = Some(state);
                    }
                }
                (None, depth)
            }
            tag @ (ROW | COLUMN | WRAP) if n == 1 && next.is_none() && destination.is_none() => {
                let depth = self.layout(tag, host, required, view)?;
                (None, depth)
            }
            TEXT if next.is_none() && destination.is_none() => {
                self.require(&mut required.text, cap.text)?;
                let mut labels = Vec::new();
                if view.is_some() {
                    labels
                        .try_reserve_exact(n)
                        .map_err(|_| self.fail(E::Budget))?;
                }
                for i in 0..n {
                    if i != 0 {
                        self.expect(TEXT)?;
                    }
                    let value = self.string(false)?;
                    if view.is_some() {
                        labels.push(Label {
                            reference: self.reference,
                            value,
                        });
                    }
                }
                if let Some(out) = view {
                    *out = Some(View::Texts(labels));
                }
                (None, 2)
            }
            BUTTON if n == 1 && next.is_some() && destination.is_none() => {
                self.require(&mut required.button, cap.button)?;
                let reference = self.reference;
                let title = self.string(false)?;
                let options = self.count()?;
                if options > self.refs.len() {
                    return Err(self.fail(E::Budget));
                }
                let mut flags = [false; 2];
                for _ in 0..options {
                    let index = match self.op()? {
                        DISABLED => {
                            self.require(&mut required.disabled, cap.disabled)?;
                            0
                        }
                        LOADING => {
                            self.require(&mut required.loading, cap.loading)?;
                            1
                        }
                        _ => return Err(self.fail(E::Instruction)),
                    };
                    flags[index] = self.flag()?;
                }
                if [self.flag()?, self.flag()?] != flags {
                    return Err(self.fail(E::Options));
                }
                self.expect(NAVIGATE)?;
                self.require(&mut required.navigate, cap.navigate)?;
                let navigation = self.reference;
                let target = self.id()?;
                if Some(target) != next {
                    return Err(self.fail(E::Navigation));
                }
                self.expect(ARGUMENT)?;
                self.require(&mut required.parameter, cap.parameter)?;
                let name = self.string(false)?;
                let value = self.string(true)?;
                if let Some(out) = view {
                    *out = Some(View::Button {
                        label: Label {
                            reference,
                            value: title,
                        },
                        disabled: flags[0],
                        loading: flags[1],
                        navigation,
                        target,
                        argument: self.reference,
                        name,
                        value,
                    });
                }
                (Some(Destination::Plain(name)), 4)
            }
            READ if n == 1 && destination.is_some() && next.is_none() => {
                let Some(Destination::Plain(parameter)) = destination else {
                    return Err(self.fail(E::Navigation));
                };
                self.require(&mut required.text, cap.text)?;
                let reference = self.reference;
                self.expect(PARAMETER)?;
                self.require(&mut required.parameter, cap.parameter)?;
                let name = self.string(false)?;
                if name != parameter {
                    return Err(self.fail(E::Navigation));
                }
                if let Some(out) = view {
                    *out = Some(View::Parameter {
                        reference,
                        parameter: self.reference,
                        name,
                    });
                }
                (None, 3)
            }
            _ => return Err(self.fail(E::Instruction)),
        };
        if depth > host.limits.depth {
            return Err(self.fail(E::Budget));
        }
        if !self.refs.is_empty() {
            return Err(self.fail(E::Reference));
        }
        if !self.input.is_empty() || self.used != self.strings.len() {
            return Err(self.fail(E::Encoding));
        }
        Ok((link, depth))
    }
}

/// 入口为单页正文、列表、表格、树、图片、图标、布局、状态，或按钮和唯一目标两页。首屏通过仍不得提前激活。
pub fn verify(host: &Host, target: Target, blocks: &[Block<'_>]) -> Result<Verified> {
    inspect(host, target, blocks, None).map(|(stats, _)| stats)
}

pub(super) fn inspect<'a>(
    host: &Host,
    target: Target,
    blocks: &[Block<'a>],
    open: Option<usize>,
) -> Result<(Verified, Option<View<'a>>)> {
    let (stats, [first, second]) =
        inspect_pages(host, target, blocks, [open == Some(0), open == Some(1)])?;
    Ok((stats, first.or(second)))
}

/// 核验始终覆盖完整目录。双页交接在同一遍解析中保留两端，避免按页重读。
pub(super) fn inspect_pages<'a>(
    host: &Host,
    target: Target,
    blocks: &[Block<'a>],
    open: [bool; 2],
) -> Result<(Verified, [Option<View<'a>>; 2])> {
    let fail = |reason| Failure {
        reason,
        page: 0,
        reference: None,
    };
    if target != host.target {
        return Err(fail(E::Target));
    }
    if !(1..=2).contains(&blocks.len()) {
        return Err(fail(E::Navigation));
    }
    let b = host.limits;
    let mut stats = Verified::default();
    // 先核完整目录。不按输入的计数无界分配。
    for (i, block) in blocks.iter().enumerate() {
        let refs = block.references;
        let fail = |reason| Failure {
            reason,
            page: i,
            reference: refs.first().copied(),
        };
        if block.bytes.len() > b.page_bytes.min(MAX.page_bytes)
            || block.bytes.len() > b.total_bytes.min(MAX.total_bytes) - stats.bytes
        {
            return Err(fail(E::Size));
        }
        if refs.len() > b.nodes.min(MAX.nodes) - stats.nodes {
            return Err(fail(E::Budget));
        }
        if refs.is_empty() {
            return Err(fail(E::Reference));
        }
        for (j, &r) in refs.iter().enumerate() {
            if r == 0
                || refs[..j].contains(&r)
                || blocks[..i].iter().any(|p| p.references.contains(&r))
            {
                return Err(Failure {
                    reason: E::Reference,
                    page: i,
                    reference: Some(r),
                });
            }
        }
        stats.nodes += refs.len();
        stats.bytes += block.bytes.len();
    }
    let mut destination = None;
    let mut views = [None, None];
    for (i, block) in blocks.iter().enumerate() {
        let mut r = Reader {
            input: block.bytes,
            refs: block.references,
            page: i,
            reference: block.references[0],
            strings: Vec::new(),
            used: 0,
        };
        stats.scratch_bytes = stats.scratch_bytes.max(r.string_table(b)?);
        let next = blocks.get(i + 1).map(|p| p.references[0]);
        let (link, depth) = r.body(
            host,
            next,
            destination,
            &mut stats,
            open[i].then_some(&mut views[i]),
        )?;
        destination = link;
        stats.pages += 1;
        stats.depth = stats.depth.max(depth);
    }
    Ok((stats, views))
}
