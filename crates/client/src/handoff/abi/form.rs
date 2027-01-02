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
struct FormIndex {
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
    draft: Label,
    label: Label,
    title: Label,
}

impl FormIndex {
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

#[unsafe(no_mangle)]
unsafe extern "C" fn nowui_text_form_index(
    producer: *const Producer,
    index: *mut FormIndex,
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
        let read = |i: &Installation<'_>| {
            if i.host.target != control::TARGET {
                return Err(Status::Unverified);
            }
            let host = Host {
                capabilities: Capabilities {
                    state: true,
                    input: true,
                    text_form: true,
                    column: true,
                    button: true,
                    ..i.host.capabilities
                },
                ..*i.host
            };
            let now = Installation { host: &host, ..*i };
            let checked = native::admit(&now, manifest, &[page]).map_err(|_| Status::Unverified)?;
            let Ok(native::View::TextForm(s)) = checked.open(&now, 1) else {
                return Err(Status::Unverified);
            };
            f.read(page, s)
        };
        unsafe { installed(&record, size_of::<Record>() as u32, read)? };
        if window.queue.closed.load(SeqCst) {
            return Err(Status::Closed);
        }
        unsafe { index.write(f) };
        Ok(())
    })
}
