//! 只读已核表单的静态来源。编辑修订、组字和动作确认均留给原窗。
use super::{
    Producer, SeqCst, Status, Target, boundary, control,
    editor::label,
    input,
    texts::{Label, Record, installed},
};
use crate::native::{self, Capabilities, Host, Installation};

#[repr(C)]
#[derive(Clone, Copy)]
struct FormIndex<D> {
    installation: Record,
    target: Target,
    display: u64,
    mount: u64,
    state: u32,
    form: u32,
    event: u32,
    parameter: u32,
    update: u32,
    receiver: u32,
    argument: u32,
    column: u32,
    item: u32,
    field: u32,
    input: u32,
    button: u32,
    submit_type: u32,
    echo: u32,
    initial: Label,
    name: Label,
    draft: D,
    label: Label,
    title: Label,
}

// 与 C 中连续的 draft_ref、checked、when_true、when_false 布局一致。
#[repr(C)]
#[derive(Clone, Copy)]
struct SwitchDraft {
    reference: u32,
    checked: u32,
    when_true: Label,
    when_false: Label,
}

impl FormIndex<Label> {
    fn read(&mut self, page: &[u8], s: native::TextForm<native::Label<'_>>) -> Result<(), Status> {
        self.state = s.state;
        self.form = s.form;
        self.event = s.event;
        self.parameter = s.parameter;
        self.update = s.update;
        self.receiver = s.receiver;
        self.argument = s.argument;
        self.item = s.item;
        self.field = s.field;
        self.input = s.input;
        self.echo = s.echo;
        self.initial = label(page, s.initial)?;
        self.name = label(page, s.name)?;
        self.draft = label(page, s.value)?;
        self.label = label(page, s.label)?;
        (self.column, self.button, self.submit_type, self.title) = match s.submitter {
            Some(b) => (b.column, b.button, b.kind, label(page, b.text)?),
            None => (
                0,
                0,
                0,
                Label {
                    reference: 0,
                    offset: 0,
                    length: 0,
                },
            ),
        };
        Ok(())
    }
}

impl FormIndex<SwitchDraft> {
    fn read(
        &mut self,
        page: &[u8],
        s: native::SwitchForm<native::Label<'_>>,
    ) -> Result<(), Status> {
        self.state = s.state;
        self.form = s.form;
        self.event = s.event;
        self.parameter = s.parameter;
        self.update = s.update;
        self.receiver = s.receiver;
        self.argument = s.argument;
        self.column = s.submitter.column;
        self.item = s.item;
        self.field = s.field;
        self.input = s.input;
        self.button = s.submitter.button;
        self.submit_type = s.submitter.kind;
        self.echo = s.echo;
        self.initial = label(page, s.initial)?;
        self.name = label(page, s.name)?;
        self.draft = SwitchDraft {
            reference: s.value.reference,
            checked: s.value.value.into(),
            when_true: label(page, s.when_true)?,
            when_false: label(page, s.when_false)?,
        };
        self.label = label(page, s.label)?;
        self.title = label(page, s.submitter.text)?;
        Ok(())
    }
}

enum Field {
    Text,
    Switch,
}

// 沿用原安装的正文与预算。字段能力由入口决定，不能由传入的页块自行声明。
fn inspect(
    record: &Record,
    manifest: &[u8],
    page: &[u8],
    field: Field,
    read: impl FnOnce(native::View<'_>) -> Result<(), Status>,
) -> Result<(), Status> {
    let check = |i: &Installation<'_>| {
        if i.host.target != control::TARGET {
            return Err(Status::Unverified);
        }
        let mut capabilities = Capabilities {
            state: true,
            column: true,
            button: true,
            ..i.host.capabilities
        };
        match field {
            Field::Text => {
                capabilities.input = true;
                capabilities.text_form = true;
            }
            Field::Switch => {
                capabilities.switch_input = true;
                capabilities.switch_form = true;
            }
        }
        let host = Host {
            capabilities,
            ..*i.host
        };
        let now = Installation { host: &host, ..*i };
        let checked = native::admit(&now, manifest, &[page]).map_err(|_| Status::Unverified)?;
        let view = checked.open(&now, 1).map_err(|_| Status::Unverified)?;
        read(view)
    };
    unsafe { installed(record, size_of::<Record>() as u32, check) }
}

#[unsafe(no_mangle)]
unsafe extern "C" fn nowui_text_form_index(
    producer: *const Producer,
    index: *mut FormIndex<Label>,
    size: u32,
    manifest: *const u8,
    manifest_length: u32,
    page: *const u8,
    page_length: u32,
) -> u32 {
    boundary(|| {
        let (window, mut f) =
            unsafe { control::context(producer, index, size, |f| (f.target, f.display, f.mount))? };
        let manifest = unsafe { input(manifest, manifest_length)? };
        let page = unsafe { input(page, page_length)? };
        let record = f.installation;
        inspect(&record, manifest, page, Field::Text, |view| {
            let native::View::TextForm(s) = view else {
                return Err(Status::Unverified);
            };
            f.read(page, s)
        })?;
        if window.queue.closed.load(SeqCst) {
            return Err(Status::Closed);
        }
        unsafe { index.write(f) };
        Ok(())
    })
}

#[unsafe(no_mangle)]
unsafe extern "C" fn nowui_switch_form_index(
    producer: *const Producer,
    index: *mut FormIndex<SwitchDraft>,
    size: u32,
    manifest: *const u8,
    manifest_length: u32,
    page: *const u8,
    page_length: u32,
) -> u32 {
    boundary(|| {
        let (window, mut f) =
            unsafe { control::context(producer, index, size, |f| (f.target, f.display, f.mount))? };
        let manifest = unsafe { input(manifest, manifest_length)? };
        let page = unsafe { input(page, page_length)? };
        let record = f.installation;
        inspect(&record, manifest, page, Field::Switch, |view| {
            let native::View::SwitchForm(s) = view else {
                return Err(Status::Unverified);
            };
            f.read(page, s)
        })?;
        if window.queue.closed.load(SeqCst) {
            return Err(Status::Closed);
        }
        unsafe { index.write(f) };
        Ok(())
    })
}
