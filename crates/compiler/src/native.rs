//! 只从同次已核的双端计划生成页块。原位映射借用该计划，宿主能力另核。
mod image;
use crate::client::CheckedPlan;
pub use image::{MonochromeBoundary, prepare_icon, prepare_image};
use nowui_client::native::{self as codec, Failure, Reason, Target};
use nowui_ir::{SourceSpan, client::*};

#[derive(Debug)]
pub struct Bundle<'a> {
    build_id: &'a str,
    origin: &'a Origin,
    target: Target,
    pages: Vec<Page<'a>>,
}

impl<'a> Bundle<'a> {
    pub fn build_id(&self) -> &'a str {
        self.build_id
    }
    pub fn origin(&self) -> &'a Origin {
        self.origin
    }
    pub fn target(&self) -> Target {
        self.target
    }
    pub fn pages(&self) -> &[Page<'a>] {
        &self.pages
    }
}

#[derive(Debug)]
pub struct Page<'a> {
    route: &'a str,
    bytes: Vec<u8>,
    references: Vec<u32>,
    sources: Vec<Source<'a>>,
}

impl<'a> Page<'a> {
    pub fn route(&self) -> &'a str {
        self.route
    }
    pub fn bytes(&self) -> &[u8] {
        &self.bytes
    }
    pub fn references(&self) -> &[u32] {
        &self.references
    }
    /// 与 references 一一对应，按页内指令顺序保留全部设置，包括被覆盖项。
    pub fn sources(&self) -> &[Source<'a>] {
        &self.sources
    }
    pub fn block(&self) -> codec::Block<'_> {
        codec::Block {
            bytes: self.bytes(),
            references: self.references(),
        }
    }
}

#[derive(Debug)]
pub enum Source<'a> {
    State(&'a StringState),
    Initial(&'a StringState),
    StateRead(&'a StateText),
    DialogOpen(&'a DialogState<bool>),
    DialogOpenInitial(&'a DialogState<bool>),
    DialogResult(&'a DialogState<String>),
    DialogInitial(&'a DialogState<String>),
    DialogButton(&'a StateButton<bool>),
    DialogCaption(&'a StateButton<bool>),
    DialogEvent(&'a StateButton<bool>),
    Dialog(&'a DialogPanel),
    DialogRead(&'a DialogPanel),
    DialogTitle(&'a DialogPanel),
    Confirm(&'a DialogAction),
    Cancel(&'a DialogAction),
    FlagUpdate(&'a StateUpdate<bool>),
    FlagValue(&'a StateUpdate<bool>),
    StateInput(&'a StateInput),
    InputRead(&'a StateInput),
    InputLabel(&'a StateInput),
    InputEvent(&'a StateInput),
    InputParameter(&'a StateInput),
    InputUpdate(&'a InputUpdate),
    InputArgument(&'a InputUpdate),
    Form(&'a StateForm),
    FieldName(&'a StateForm),
    FieldInitial(&'a StateForm),
    FormEvent(&'a StateForm),
    FormParameter(&'a StateForm),
    FormUpdate(&'a MemberUpdate),
    FormReceiver(&'a MemberUpdate),
    FormArgument(&'a MemberUpdate),
    WhenTrue(&'a FormBranch),
    WhenFalse(&'a FormBranch),
    FormColumn(&'a FormColumn),
    FormItem(&'a FormItem),
    Field(&'a FormItem),
    Label(&'a FormItem),
    FormInput(&'a FormInput),
    FormSwitch(&'a FormInput),
    SubmitButton(&'a SubmitButton),
    SubmitType(&'a SubmitButton),
    SubmitText(&'a SubmitButton),
    PickerState(&'a PickerInput),
    PickerInitial(&'a PickerInput),
    PickerInput(&'a DirectInput),
    PickerRead(&'a DirectInput),
    PickerLabel(&'a DirectInput),
    PickerEvent(&'a DirectInput),
    NumberState(&'a NumberInput),
    NumberInitial(&'a NumberInput),
    NumberInput(&'a NumberField),
    NumberRead(&'a NumberField),
    NumberLabel(&'a NumberField),
    NumberEvent(&'a NumberField),
    SwitchState(&'a SwitchInput),
    SwitchInitial(&'a SwitchInput),
    SwitchInput(&'a SwitchField),
    SwitchRead(&'a SwitchField),
    SwitchLabel(&'a SwitchField),
    SwitchEvent(&'a SwitchField),
    SwitchDisabled(&'a SwitchDisabled),
    ChoiceState(&'a ChoiceInput),
    ChoiceInitial(&'a ChoiceInput),
    ChoiceInput(&'a ChoiceGroup),
    ChoiceRead(&'a ChoiceGroup),
    ChoiceLabel(&'a ChoiceGroup),
    ChoiceEvent(&'a ChoiceGroup),
    ChoiceDisabled(&'a SwitchDisabled),
    ChoiceOption(&'a ChoiceOption),
    StateButton(&'a StateButton),
    Caption(&'a StateButton),
    Event(&'a StateButton),
    Update(&'a StateUpdate),
    Value(&'a StateUpdate),
    Page(&'a PageSite),
    Content(&'a Content),
    Stack(&'a StaticStack),
    Image(&'a StaticImage),
    Icon(&'a StaticIcon),
    ImageSource(&'a ImageUse),
    ImageFallback(&'a ImageUse),
    ImageWidth(&'a ImageAttribute<u64>),
    ImageHeight(&'a ImageAttribute<u64>),
    Decorative(&'a SourceSpan),
    AccessibilityLabel(&'a ImageAttribute<String>),
    IndexList(&'a StaticIndexList),
    IndexSection(&'a IndexSection),
    List(&'a StaticList),
    ListRow(&'a ListRow),
    Table(&'a StaticTable),
    TableColumn(&'a TableColumn),
    TableRow(&'a TableRow),
    TableCell(&'a TableCell),
    Tree(&'a StaticTree),
    TreeNode(&'a TreeNode),
    Row(&'a Container),
    Column(&'a Container),
    Wrap(&'a Container),
    Expanded(&'a Container),
    Text(&'a Text),
    Button(&'a Button),
    Setting {
        property: &'a Property,
        spread: Option<&'a Attribute>,
    },
    RouteCaption(&'a Button),
    RouteEvent(&'a Button),
    Await(&'a RouteAction),
    Confirmed(&'a RouteAction),
    ResultRead(&'a RouteAction),
    RouteUpdate(&'a MemberUpdate),
    ResultField(&'a RouteResult),
    FinishButton(&'a FinishButton),
    FinishRead(&'a RouteLabel),
    FinishEvent(&'a FinishButton),
    FinishRoute(&'a FinishCall),
    ArgumentValue(&'a Argument),
    Navigation(&'a Navigation),
    Argument(&'a Argument),
    Read(&'a TextReference),
    Parameter(&'a Parameter),
}

impl<'a> Source<'a> {
    fn kind(&self) -> &'static str {
        match self {
            Self::State(_)
            | Self::DialogOpen(_)
            | Self::DialogResult(_)
            | Self::PickerState(_)
            | Self::NumberState(_)
            | Self::SwitchState(_)
            | Self::ChoiceState(_) => "state",
            Self::Initial(_)
            | Self::DialogOpenInitial(_)
            | Self::DialogInitial(_)
            | Self::PickerInitial(_)
            | Self::NumberInitial(_)
            | Self::SwitchInitial(_)
            | Self::ChoiceInitial(_) => "initial",
            Self::StateInput(_) | Self::FormInput(_) => "input",
            Self::Form(_) => "form",
            Self::FieldName(_) => "fieldName",
            Self::FieldInitial(_) => "fieldInitial",
            Self::FormReceiver(_) => "receiver",
            Self::WhenTrue(_) => "whenTrue",
            Self::WhenFalse(_) => "whenFalse",
            Self::FormItem(_) => "item",
            Self::Field(_) => "field",
            Self::Label(_) => "label",
            Self::SubmitType(_) => "submitType",
            Self::PickerInput(_) => "pickerInput",
            Self::NumberInput(_) => "numberInput",
            Self::SwitchInput(_) | Self::FormSwitch(_) => "switchInput",
            Self::ChoiceInput(_) => "choiceInput",
            Self::ChoiceOption(_) => "choiceOption",
            Self::SwitchDisabled(_) | Self::ChoiceDisabled(_) => "disabled",
            Self::Event(_)
            | Self::RouteEvent(_)
            | Self::FinishEvent(_)
            | Self::DialogEvent(_)
            | Self::InputEvent(_)
            | Self::FormEvent(_)
            | Self::PickerEvent(_)
            | Self::NumberEvent(_)
            | Self::SwitchEvent(_)
            | Self::ChoiceEvent(_) => "event",
            Self::Update(_)
            | Self::RouteUpdate(_)
            | Self::FlagUpdate(_)
            | Self::InputUpdate(_)
            | Self::FormUpdate(_) => "update",
            Self::Value(_) | Self::ArgumentValue(_) | Self::FlagValue(_) => "value",
            Self::Dialog(_) => "dialog",
            Self::DialogTitle(_) => "title",
            Self::Confirm(_) => "confirm",
            Self::Cancel(_) => "cancel",
            Self::Page(_) => "page",
            Self::Content(_) => "content",
            Self::Stack(_) => "stack",
            Self::Image(_) => "image",
            Self::Icon(_) => "icon",
            Self::ImageSource(_) => "source",
            Self::ImageFallback(_) => "fallback",
            Self::ImageWidth(_) => "width",
            Self::ImageHeight(_) => "height",
            Self::Decorative(_) => "decorative",
            Self::AccessibilityLabel(_)
            | Self::InputLabel(_)
            | Self::PickerLabel(_)
            | Self::NumberLabel(_)
            | Self::SwitchLabel(_)
            | Self::ChoiceLabel(_) => "accessibilityLabel",
            Self::IndexList(_) => "indexList",
            Self::IndexSection(_) => "indexSection",
            Self::List(_) => "list",
            Self::ListRow(_) => "listRow",
            Self::Table(_) => "table",
            Self::TableColumn(_) => "tableColumn",
            Self::TableRow(_) => "tableRow",
            Self::TableCell(_) => "tableCell",
            Self::Tree(_) => "tree",
            Self::TreeNode(_) => "treeNode",
            Self::Row(_) => "row",
            Self::Column(_) | Self::FormColumn(_) => "column",
            Self::Wrap(_) => "wrap",
            Self::Expanded(_) => "expanded",
            Self::Text(_)
            | Self::Caption(_)
            | Self::RouteCaption(_)
            | Self::DialogCaption(_)
            | Self::SubmitText(_) => "text",
            Self::Button(_)
            | Self::FinishButton(_)
            | Self::StateButton(_)
            | Self::DialogButton(_)
            | Self::SubmitButton(_) => "button",
            Self::Setting { property, .. } => match property.name.as_str() {
                "disabled" => "disabled",
                "loading" => "loading",
                _ => unreachable!("已核按钮设置"),
            },
            Self::Await(_) => "await",
            Self::Confirmed(_) => "confirmed",
            Self::ResultRead(_) => "resultRead",
            Self::ResultField(_) => "resultField",
            Self::FinishRoute(_) => "finishRoute",
            Self::Navigation(_) => "navigation",
            Self::Argument(_) | Self::InputArgument(_) | Self::FormArgument(_) => "argument",
            Self::Read(_)
            | Self::FinishRead(_)
            | Self::StateRead(_)
            | Self::DialogRead(_)
            | Self::InputRead(_)
            | Self::PickerRead(_)
            | Self::NumberRead(_)
            | Self::SwitchRead(_)
            | Self::ChoiceRead(_) => "read",
            Self::Parameter(_) | Self::InputParameter(_) | Self::FormParameter(_) => "parameter",
        }
    }

    pub fn span(&self) -> &'a SourceSpan {
        match self {
            Self::State(s) => &s.span,
            Self::Initial(s) => &s.initial_span,
            Self::StateRead(s) => &s.expression_span,
            Self::DialogOpen(s) => &s.span,
            Self::DialogOpenInitial(s) => &s.initial_span,
            Self::DialogResult(s) => &s.span,
            Self::DialogInitial(s) => &s.initial_span,
            Self::DialogButton(b) => &b.tag_span,
            Self::DialogCaption(b) => &b.value_span,
            Self::DialogEvent(b) => &b.handler_span,
            Self::Dialog(panel) => &panel.tag_span,
            Self::DialogRead(panel) => &panel.read_span,
            Self::DialogTitle(panel) => &panel.title_span,
            Self::Confirm(action) | Self::Cancel(action) => &action.handler_span,
            Self::FlagUpdate(write) => &write.setter_span,
            Self::FlagValue(write) => &write.value_span,
            Self::StateInput(s) => &s.tag_span,
            Self::InputRead(s) => &s.read_span,
            Self::InputLabel(s) => &s.label_span,
            Self::InputEvent(s) => &s.handler_span,
            Self::InputParameter(s) => &s.parameter_span,
            Self::InputUpdate(s) => &s.setter_span,
            Self::InputArgument(s) => &s.argument_span,
            Self::Form(f) => &f.tag_span,
            Self::FieldName(f) => &f.name_span,
            Self::FieldInitial(f) => &f.value_span,
            Self::FormEvent(f) => &f.submit_span,
            Self::FormParameter(f) => &f.parameter_span,
            Self::FormUpdate(u) | Self::RouteUpdate(u) => &u.setter_span,
            Self::FormReceiver(u) => &u.receiver_span,
            Self::FormArgument(u) => &u.member_span,
            Self::WhenTrue(b) | Self::WhenFalse(b) => &b.value_span,
            Self::FormColumn(c) => &c.tag_span,
            Self::FormItem(i) => &i.tag_span,
            Self::Field(i) => &i.field_span,
            Self::Label(i) => &i.label_span,
            Self::FormInput(i) | Self::FormSwitch(i) => &i.tag_span,
            Self::SubmitButton(b) => &b.tag_span,
            Self::SubmitType(b) => &b.type_span,
            Self::SubmitText(b) => &b.value_span,
            Self::PickerState(s) => &s.span,
            Self::PickerInitial(s) => &s.initial_span,
            Self::NumberState(s) => &s.span,
            Self::NumberInitial(s) => &s.initial_span,
            Self::PickerInput(s) | Self::NumberInput(s) => &s.tag_span,
            Self::PickerRead(s) | Self::NumberRead(s) => &s.read_span,
            Self::PickerLabel(s) | Self::NumberLabel(s) => &s.label_span,
            Self::PickerEvent(s) | Self::NumberEvent(s) => &s.handler_span,
            Self::SwitchState(s) => &s.span,
            Self::SwitchInitial(s) => &s.initial_span,
            Self::SwitchInput(s) => &s.tag_span,
            Self::SwitchRead(s) => &s.read_span,
            Self::SwitchLabel(s) => &s.label_span,
            Self::SwitchEvent(s) => &s.handler_span,
            Self::SwitchDisabled(s) | Self::ChoiceDisabled(s) => &s.value_span,
            Self::ChoiceState(s) => &s.span,
            Self::ChoiceInitial(s) => &s.initial_span,
            Self::ChoiceInput(s) => &s.tag_span,
            Self::ChoiceRead(s) => &s.read_span,
            Self::ChoiceLabel(s) => &s.label_span,
            Self::ChoiceEvent(s) => &s.handler_span,
            Self::ChoiceOption(option) => &option.span,
            Self::StateButton(s) => &s.tag_span,
            Self::Caption(s) => &s.value_span,
            Self::Event(s) => &s.handler_span,
            Self::Update(s) => &s.setter_span,
            Self::Value(s) => &s.value_span,
            Self::Page(p) => &p.declaration,
            Self::Content(c) => &c.tag_span,
            Self::Stack(stack) => &stack.tag_span,
            Self::Image(image) => &image.tag_span,
            Self::Icon(icon) => &icon.tag_span,
            Self::ImageSource(site) | Self::ImageFallback(site) => &site.span,
            Self::ImageWidth(size) | Self::ImageHeight(size) => &size.value_span,
            Self::Decorative(span) => span,
            Self::AccessibilityLabel(label) => &label.value_span,
            Self::IndexList(index) => &index.tag_span,
            Self::IndexSection(section) => &section.tag_span,
            Self::List(list) => &list.tag_span,
            Self::ListRow(row) => &row.span,
            Self::Table(table) => &table.tag_span,
            Self::TableColumn(column) => &column.col_key_span,
            Self::TableRow(row) => &row.span,
            Self::TableCell(cell) => &cell.text_span,
            Self::Tree(tree) => &tree.tag_span,
            Self::TreeNode(node) => &node.key_span,
            Self::Row(c) | Self::Column(c) | Self::Wrap(c) | Self::Expanded(c) => &c.tag_span,
            Self::Text(t) => &t.value_span,
            Self::Button(b) => &b.tag_span,
            Self::Setting { property, .. } => &property.name_span,
            Self::RouteCaption(b) => &b.value_span,
            Self::RouteEvent(b) => &b.handler_span,
            Self::Await(a) => &a.await_span,
            Self::Confirmed(a) => &a.guard_span,
            Self::ResultRead(a) => &a.field_span,
            Self::ResultField(r) => &r.name_span,
            Self::FinishButton(b) => &b.tag_span,
            Self::FinishRead(r) => &r.expression_span,
            Self::FinishEvent(b) => &b.handler_span,
            Self::FinishRoute(c) => &c.span,
            Self::ArgumentValue(a) => &a.value_span,
            Self::Navigation(n) => &n.span,
            Self::Argument(a) => &a.span,
            Self::Read(r) => &r.expression_span,
            Self::Parameter(p) => &p.span,
        }
    }
}

type SelectedPage<'a> = (&'a str, &'a PageSite, &'a Content);

struct Selected<'a> {
    build_id: &'a str,
    origin: &'a Origin,
    first: SelectedPage<'a>,
    second: Option<SelectedPage<'a>>,
}

fn select(plan: &CheckedPlan, target: Target) -> Result<Selected<'_>, Failure> {
    use Target::*;
    let (build_id, origin, first, second) = match (plan.plan(), target) {
        (
            Plan::WebDocument {
                build_id,
                origin,
                document,
                destination,
            },
            MacOs | Windows | Linux,
        ) => {
            fn view(d: &Document) -> (&str, &PageSite, &Content) {
                (&d.address, &d.page, &d.body)
            }
            (
                build_id,
                origin,
                view(document),
                destination.as_deref().map(view),
            )
        }
        (
            Plan::AppNavigation {
                build_id,
                origin,
                root,
                push_target,
            },
            Ios | Android | HarmonyOs,
        ) => {
            fn view(s: &Screen) -> (&str, &PageSite, &Content) {
                (&s.route, &s.page, &s.content)
            }
            (
                build_id,
                origin,
                view(root),
                push_target.as_deref().map(view),
            )
        }
        _ => {
            return Err(Failure {
                page: 0,
                reference: None,
                reason: Reason::Target,
            });
        }
    };
    Ok(Selected {
        build_id,
        origin,
        first,
        second,
    })
}

pub fn compile(plan: &CheckedPlan, target: Target) -> Result<Bundle<'_>, Failure> {
    let Selected {
        build_id,
        origin,
        first,
        second,
    } = select(plan, target)?;
    let mut pages = Vec::new();
    let mut next = 1;
    for (page, (route, site, content)) in std::iter::once(first).chain(second).enumerate() {
        let mut sources = Vec::new();
        let start = next;
        let mut assign = |source| {
            sources.push(source);
            let id = next;
            next += 1;
            id
        };
        let id = assign(Source::Page(site));
        let root = assign(Source::Content(content));
        let unsupported = || Failure {
            page,
            reference: None,
            reason: Reason::Capability,
        };
        let mac_only = content.finish.is_some()
            || content.picker_input.is_some()
            || content.dialog.is_some()
            || content
                .state
                .as_ref()
                .is_some_and(|s| s.route_action.is_some() || s.form.is_some());
        if (mac_only && target != Target::MacOs)
            || content.show_list.is_some()
            || (content.number_input.is_some() && target != Target::Android)
            || (content.index_list.is_some() && target != Target::Ios)
            || content.show.is_some()
            || content.stack.is_some()
            || content.image.is_some()
            || content.icon.is_some()
        {
            return Err(unsupported());
        }
        let body = if let Some(list) = &content.list {
            codec::Body::List(lower_list(list, &mut assign))
        } else if let Some(table) = &content.table {
            codec::Body::Table(lower_table(table, &mut assign))
        } else if let Some(tree) = &content.tree {
            codec::Body::Tree(lower_tree(tree, &mut assign, page)?)
        } else if let Some(index) = &content.index_list {
            codec::Body::IndexList(codec::IndexList {
                reference: assign(Source::IndexList(index)),
                sections: index
                    .sections
                    .iter()
                    .map(|section| codec::IndexSection {
                        reference: assign(Source::IndexSection(section)),
                        value: section.value.clone(),
                        label: section.label.clone(),
                        list: lower_list(&section.list, &mut assign),
                    })
                    .collect(),
            })
        } else if let Some(state) = &content.choice_input {
            codec::Body::ChoiceInput(lower_choice(state, &mut assign))
        } else if let Some(state) = &content.switch_input {
            let input = &state.input;
            codec::Body::SwitchInput(codec::SwitchInput {
                state: assign(Source::SwitchState(state)),
                initial: codec::Flag {
                    reference: assign(Source::SwitchInitial(state)),
                    value: state.initial,
                },
                input: assign(Source::SwitchInput(input)),
                read: assign(Source::SwitchRead(input)),
                label: codec::Text {
                    reference: assign(Source::SwitchLabel(input)),
                    value: input.label.clone(),
                },
                event: assign(Source::SwitchEvent(input)),
                disabled: input.disabled.as_ref().map(|flag| codec::Flag {
                    reference: assign(Source::SwitchDisabled(flag)),
                    value: flag.value,
                }),
            })
        } else if let Some(state) = &content.picker_input {
            let input = &state.input;
            codec::Body::PickerInput(codec::PickerInput {
                state: assign(Source::PickerState(state)),
                initial: codec::Text {
                    reference: assign(Source::PickerInitial(state)),
                    value: state.initial.clone(),
                },
                kind: match state.parse.name {
                    PickerType::DateOnly => codec::PickerType::DateOnly,
                    PickerType::TimeOnly => codec::PickerType::TimeOnly,
                },
                input: assign(Source::PickerInput(input)),
                read: assign(Source::PickerRead(input)),
                label: codec::Text {
                    reference: assign(Source::PickerLabel(input)),
                    value: input.label.clone(),
                },
                event: assign(Source::PickerEvent(input)),
            })
        } else if let Some(state) = &content.number_input {
            let input = &state.input;
            codec::Body::NumberInput(codec::NumberInput {
                state: assign(Source::NumberState(state)),
                initial: assign(Source::NumberInitial(state)),
                input: assign(Source::NumberInput(input)),
                read: assign(Source::NumberRead(input)),
                label: codec::Text {
                    reference: assign(Source::NumberLabel(input)),
                    value: input.label.clone(),
                },
                event: assign(Source::NumberEvent(input)),
            })
        } else if let Some(dialog) = &content.dialog {
            codec::Body::Dialog(lower_dialog(dialog, &mut assign))
        } else if let Some(state) = &content.state {
            let result = second.and_then(|(_, page, _)| page.result.as_deref());
            lower_state(state, result, &mut assign).ok_or_else(unsupported)?
        } else if let Some(finish) = &content.finish {
            lower_finish(site, finish, &mut assign).ok_or_else(unsupported)?
        } else if let Some(layout) = &content.layout {
            codec::Body::Layout(lower_layout(layout, &mut assign))
        } else if let Some(button) = &content.button {
            codec::Body::Button(lower_button(button, &mut assign))
        } else if let (Some(read), Some(param)) = (&content.reference, &site.parameter) {
            codec::Body::Parameter {
                reference: assign(Source::Read(read)),
                parameter: assign(Source::Parameter(param)),
                name: param.name.clone(),
            }
        } else {
            if content.texts.len() > codec::MAX.nodes - 2 {
                return Err(Failure {
                    page,
                    reference: Some(root),
                    reason: Reason::Budget,
                });
            }
            codec::Body::Texts(
                content
                    .texts
                    .iter()
                    .map(|text| lower_text(text, &mut assign))
                    .collect(),
            )
        };
        let bytes = codec::encode(&codec::Page {
            page: id,
            content: root,
            body,
        })
        .map_err(|e| Failure { page, ..e })?;
        pages.push(Page {
            route,
            bytes,
            references: (start..next).collect(),
            sources,
        });
    }
    Ok(Bundle {
        build_id,
        origin,
        target,
        pages,
    })
}

fn lower_choice<'a>(
    state: &'a ChoiceInput,
    assign: &mut impl FnMut(Source<'a>) -> u32,
) -> codec::ChoiceInput {
    let input = &state.input;
    codec::ChoiceInput {
        state: assign(Source::ChoiceState(state)),
        initial: assign(Source::ChoiceInitial(state)),
        // 初值和候选各自保留原序。由编码器按键建立二者的对应关系。
        selected: state.initial.iter().map(|item| item.key.clone()).collect(),
        input: assign(Source::ChoiceInput(input)),
        kind: match input.kind {
            ChoiceKind::Radio => codec::ChoiceKind::Radio,
            ChoiceKind::Checkbox => codec::ChoiceKind::Checkbox,
        },
        read: assign(Source::ChoiceRead(input)),
        label: codec::Text {
            reference: assign(Source::ChoiceLabel(input)),
            value: input.label.clone(),
        },
        event: assign(Source::ChoiceEvent(input)),
        disabled: input.disabled.as_ref().map(|flag| codec::Flag {
            reference: assign(Source::ChoiceDisabled(flag)),
            value: flag.value,
        }),
        options: input
            .options
            .iter()
            .map(|option| codec::ChoiceOption {
                reference: assign(Source::ChoiceOption(option)),
                key: option.key.clone(),
                label: option.label.clone(),
            })
            .collect(),
    }
}

// 列与每行单元格在计划中已按同一列序核对。同文仍逐项分配来源。
fn lower_table<'a>(
    table: &'a StaticTable,
    assign: &mut impl FnMut(Source<'a>) -> u32,
) -> codec::Table {
    codec::Table {
        reference: assign(Source::Table(table)),
        columns: table
            .columns
            .iter()
            .map(|column| codec::Text {
                reference: assign(Source::TableColumn(column)),
                value: column.title.clone(),
            })
            .collect(),
        rows: table
            .rows
            .iter()
            .map(|row| codec::TableRow {
                reference: assign(Source::TableRow(row)),
                key: row.key.clone(),
                cells: row
                    .cells
                    .iter()
                    .map(|cell| codec::Text {
                        reference: assign(Source::TableCell(cell)),
                        value: cell.text.clone(),
                    })
                    .collect(),
            })
            .collect(),
    }
}

fn lower_tree<'a>(
    tree: &'a StaticTree,
    assign: &mut impl FnMut(Source<'a>) -> u32,
    page: usize,
) -> Result<codec::Tree, Failure> {
    let reference = assign(Source::Tree(tree));
    let mut path = Vec::with_capacity(codec::MAX.depth);
    let mut nodes = Vec::with_capacity(tree.nodes.len());
    for node in &tree.nodes {
        // 已核前序只需退回到直接父键的原位。根项没有父键，会退出整条路径。
        while path
            .last()
            .is_some_and(|&key| Some(key) != node.parent_key_span.as_ref())
        {
            path.pop();
        }
        path.push(&node.key_span);
        let reference = assign(Source::TreeNode(node));
        // Page 和 Tree 占前两层，先核深度再将层级写成一个字节。
        if path.len() + 2 > codec::MAX.depth {
            return Err(Failure {
                page,
                reference: Some(reference),
                reason: Reason::Budget,
            });
        }
        nodes.push(codec::TreeNode {
            reference,
            level: path.len() as u8,
            key: node.key.clone(),
            text: node.text.clone(),
        });
    }
    Ok(codec::Tree {
        reference,
        label: tree.label.clone(),
        nodes,
    })
}

fn lower_list<'a>(
    list: &'a StaticList,
    assign: &mut impl FnMut(Source<'a>) -> u32,
) -> codec::List<String> {
    // 引用只定位本次原行。行身份取原字符串，换序和同文都不能改变它。
    codec::List {
        reference: assign(Source::List(list)),
        rows: list
            .rows
            .iter()
            .map(|row| codec::ListRow {
                reference: assign(Source::ListRow(row)),
                key: row.key.clone(),
                text: row.text.clone(),
            })
            .collect(),
    }
}

fn lower_text<'a>(text: &'a Text, assign: &mut impl FnMut(Source<'a>) -> u32) -> codec::Text {
    codec::Text {
        reference: assign(Source::Text(text)),
        value: text.value.clone(),
    }
}

fn lower_layout<'a>(
    layout: &'a Layout,
    assign: &mut impl FnMut(Source<'a>) -> u32,
) -> codec::Layout {
    // 先为容器定位，再沿源码顺序进入直接子项。相同正文也保留每次使用。
    let mut container = |node: &'a Container, source| codec::Container {
        reference: assign(source),
        children: node
            .children
            .iter()
            .map(|child| lower_layout(child, assign))
            .collect(),
    };
    match layout {
        Layout::Row(c) => codec::Layout::Row(container(c, Source::Row(c))),
        Layout::Column(c) => codec::Layout::Column(container(c, Source::Column(c))),
        Layout::Wrap(c) => codec::Layout::Wrap(container(c, Source::Wrap(c))),
        Layout::Expanded(c) => codec::Layout::Expanded(container(c, Source::Expanded(c))),
        Layout::Text(t) => codec::Layout::Text(lower_text(t, assign)),
    }
}

fn text(reference: u32, value: &str) -> codec::Text {
    codec::Text {
        reference,
        value: value.to_owned(),
    }
}

// 两个状态按用途，两个决定按确认、取消分配引用，声明和属性的先后不改变角色。
fn lower_dialog<'a>(
    dialog: &'a Dialog,
    assign: &mut impl FnMut(Source<'a>) -> u32,
) -> codec::Dialog {
    let button = &dialog.button;
    let panel = &dialog.panel;
    let yes = &panel.confirm;
    let no = &panel.cancel;
    let update = yes.update.as_ref().expect("已核确认先更新结果");
    let flag = |reference, value| codec::Flag { reference, value };
    codec::Dialog {
        open: assign(Source::DialogOpen(&dialog.open)),
        open_initial: flag(
            assign(Source::DialogOpenInitial(&dialog.open)),
            dialog.open.initial,
        ),
        result: assign(Source::DialogResult(&dialog.result)),
        initial: text(
            assign(Source::DialogInitial(&dialog.result)),
            &dialog.result.initial,
        ),
        button: assign(Source::DialogButton(button)),
        caption: text(assign(Source::DialogCaption(button)), &button.value),
        event: assign(Source::DialogEvent(button)),
        show: assign(Source::FlagUpdate(&button.update)),
        show_value: flag(
            assign(Source::FlagValue(&button.update)),
            button.update.value,
        ),
        read: assign(Source::StateRead(&dialog.text)),
        panel: assign(Source::Dialog(panel)),
        open_read: assign(Source::DialogRead(panel)),
        title: text(assign(Source::DialogTitle(panel)), &panel.title),
        body: lower_text(&panel.text, assign),
        confirm: assign(Source::Confirm(yes)),
        update: assign(Source::Update(update)),
        value: text(assign(Source::Value(update)), &update.value),
        finish: assign(Source::FlagUpdate(&yes.close)),
        finish_value: flag(assign(Source::FlagValue(&yes.close)), yes.close.value),
        cancel: assign(Source::Cancel(no)),
        dismiss: assign(Source::FlagUpdate(&no.close)),
        dismiss_value: flag(assign(Source::FlagValue(&no.close)), no.close.value),
    }
}

fn lower_state<'a>(
    state: &'a StringState,
    result: Option<&RouteResult>,
    assign: &mut impl FnMut(Source<'a>) -> u32,
) -> Option<codec::Body> {
    let reference = assign(Source::State(state));
    let initial = text(assign(Source::Initial(state)), &state.initial);
    if let Some(action) = &state.route_action {
        let result = result?;
        let b = &action.button;
        let button = assign(Source::Button(b));
        let label = text(assign(Source::RouteCaption(b)), &b.value);
        let event = assign(Source::RouteEvent(b));
        let wait = assign(Source::Await(action));
        let navigation = assign(Source::Navigation(&b.navigation));
        let (argument, value) = route_argument(&b.navigation.parameter, assign);
        let confirmed = assign(Source::Confirmed(action));
        let result_read = text(assign(Source::ResultRead(action)), &result.name);
        let update = assign(Source::RouteUpdate(&action.update));
        let read = assign(Source::StateRead(&state.text));
        return Some(codec::Body::RouteWait(codec::RouteWait {
            state: reference,
            initial,
            button,
            label,
            event,
            wait,
            navigation,
            // 本页最后一条是原状态读取，目标页首引用紧随其后。
            target: read + 1,
            argument,
            value,
            confirmed,
            result_read,
            update,
            read,
        }));
    }
    // 输入值和正文共用状态，但每次读取都要能回到自己的表达式。
    if let Some(input) = &state.input {
        return Some(codec::Body::Input(codec::Input {
            state: reference,
            initial,
            input: assign(Source::StateInput(input)),
            read: assign(Source::InputRead(input)),
            label: codec::Text {
                reference: assign(Source::InputLabel(input)),
                value: input.label.clone(),
            },
            event: assign(Source::InputEvent(input)),
            parameter: assign(Source::InputParameter(input)),
            update: assign(Source::InputUpdate(&input.update)),
            argument: assign(Source::InputArgument(&input.update)),
            echo: assign(Source::StateRead(&state.text)),
        }));
    }
    if let Some(form) = &state.form {
        return lower_form(reference, initial, form, &state.text, assign);
    }
    let button = state.button.as_deref()?;
    let update = &button.update;
    Some(codec::Body::State(codec::State {
        state: reference,
        initial,
        read: assign(Source::StateRead(&state.text)),
        button: assign(Source::StateButton(button)),
        label: codec::Text {
            reference: assign(Source::Caption(button)),
            value: button.value.clone(),
        },
        event: assign(Source::Event(button)),
        update: assign(Source::Update(update)),
        value: codec::Text {
            reference: assign(Source::Value(update)),
            value: update.value.clone(),
        },
    }))
}

// 输入和返回可同名同值，分别沿原调用分配字段与值的位置。
fn route_argument<'a>(
    argument: &'a Argument,
    assign: &mut impl FnMut(Source<'a>) -> u32,
) -> (codec::Text, codec::Text) {
    (
        text(assign(Source::Argument(argument)), &argument.name),
        text(assign(Source::ArgumentValue(argument)), &argument.value),
    )
}

fn lower_finish<'a>(
    page: &'a PageSite,
    finish: &'a FinishButton,
    assign: &mut impl FnMut(Source<'a>) -> u32,
) -> Option<codec::Body> {
    let parameter = page.parameter.as_ref()?;
    let result = page.result.as_ref()?;
    let parameter = text(assign(Source::Parameter(parameter)), &parameter.name);
    let result_field = text(assign(Source::ResultField(result)), &result.name);
    let button = assign(Source::FinishButton(finish));
    let read = assign(Source::FinishRead(&finish.label));
    let event = assign(Source::FinishEvent(finish));
    let call = assign(Source::FinishRoute(&finish.call));
    let (argument, value) = route_argument(&finish.call.argument, assign);
    Some(codec::Body::RouteFinish(codec::RouteFinish {
        parameter,
        result_field,
        button,
        read,
        event,
        finish: call,
        argument,
        value,
    }))
}

fn lower_form<'a>(
    state: u32,
    initial: codec::Text,
    form: &'a StateForm,
    echo: &'a StateText,
    assign: &mut impl FnMut(Source<'a>) -> u32,
) -> Option<codec::Body> {
    let editor = form.editor()?;
    let item = &form.item;
    let form_site = assign(Source::Form(form));
    let name = text(assign(Source::FieldName(form)), &form.name);
    let field_initial = assign(Source::FieldInitial(form));
    let event = assign(Source::FormEvent(form));
    let parameter = assign(Source::FormParameter(form));
    let update = assign(Source::FormUpdate(&form.update));
    let receiver = assign(Source::FormReceiver(&form.update));
    let argument = assign(Source::FormArgument(&form.update));
    // 两支是提交表达式的一部分，按原序分别分配引用，不按初始开关值预选。
    let (control, branches) = match editor {
        FormEditor::Input(input, _) => (Source::FormInput(input), None),
        FormEditor::Switch(input, _, b) => (
            Source::FormSwitch(input),
            Some((
                text(assign(Source::WhenTrue(&b.when_true)), &b.when_true.value),
                text(
                    assign(Source::WhenFalse(&b.when_false)),
                    &b.when_false.value,
                ),
            )),
        ),
    };
    // 显式列先于字段项，提交按钮紧随编辑器。直属项没有这两处来源。
    let submitter = form
        .submitter
        .as_deref()
        .map(|s| (assign(Source::FormColumn(&s.column)), &s.button));
    let field_item = assign(Source::FormItem(item));
    let field = assign(Source::Field(item));
    let label = text(assign(Source::Label(item)), &item.label);
    let input = assign(control);
    let submitter = submitter.map(|(column, button)| codec::FormSubmitter {
        column,
        button: assign(Source::SubmitButton(button)),
        kind: assign(Source::SubmitType(button)),
        text: text(assign(Source::SubmitText(button)), &button.value),
    });
    let echo = assign(Source::StateRead(echo));
    Some(match editor {
        FormEditor::Input(_, draft) => codec::Body::TextForm(codec::TextForm {
            state,
            initial,
            form: form_site,
            name,
            value: text(field_initial, draft),
            event,
            parameter,
            update,
            receiver,
            argument,
            item: field_item,
            field,
            label,
            input,
            submitter,
            echo,
        }),
        FormEditor::Switch(_, value, _) => {
            let (when_true, when_false) = branches?;
            codec::Body::SwitchForm(codec::SwitchForm {
                state,
                initial,
                form: form_site,
                name,
                value: codec::Flag {
                    reference: field_initial,
                    value,
                },
                event,
                parameter,
                update,
                receiver,
                argument,
                when_true,
                when_false,
                item: field_item,
                field,
                label,
                input,
                submitter: submitter?,
                echo,
            })
        }
    })
}

fn lower_button<'a>(
    button: &'a Button,
    assign: &mut impl FnMut(Source<'a>) -> u32,
) -> codec::Button {
    let reference = assign(Source::Button(button));
    let mut options = Vec::new();
    let (mut disabled, mut loading) = (false, false);
    if let Some(named) = &button.named {
        for attr in &named.attributes {
            let (spread, items) = match attr {
                Attribute::Spread { properties, .. } => (Some(attr), properties.as_slice()),
                Attribute::Property(_) => (None, std::slice::from_ref(attr)),
            };
            for item in items {
                let Attribute::Property(p) = item else {
                    unreachable!("已核单层属性展开")
                };
                let AttributeValue::Boolean(value) = p.value else {
                    continue;
                }; // onClick 由导航指令承接
                let property = match p.name.as_str() {
                    "disabled" => {
                        disabled = value;
                        codec::Property::Disabled
                    }
                    "loading" => {
                        loading = value;
                        codec::Property::Loading
                    }
                    _ => unreachable!("已核按钮属性"),
                };
                options.push(codec::Setting {
                    reference: assign(Source::Setting {
                        property: p,
                        spread,
                    }),
                    property,
                    value,
                });
            }
        }
    }
    let nav = &button.navigation;
    let navigation = assign(Source::Navigation(nav));
    let argument = assign(Source::Argument(&nav.parameter));
    // 已核双页形状中，参数之后紧接目标页。跨页引用不另分配编号。
    codec::Button {
        reference,
        value: button.value.clone(),
        options,
        disabled,
        loading,
        navigation,
        target: argument + 1,
        argument,
        name: nav.parameter.name.clone(),
        argument_value: nav.parameter.value.clone(),
    }
}

impl Bundle<'_> {
    /// 构建工具按页号和页内引用顺序查原位。只绑定同次清单，不随页块交给宿主。
    pub fn source_map(&self) -> Result<Vec<u8>, Failure> {
        #[derive(serde::Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Map<'a> {
            manifest_sha256: String,
            pages: Vec<Vec<Site<'a>>>,
        }
        #[derive(serde::Serialize)]
        struct Site<'a> {
            kind: &'static str,
            span: &'a SourceSpan,
        }

        let manifest_sha256 = nowui_ir::digest_bytes(&self.manifest()?).map_err(|_| Failure {
            reason: Reason::Digest,
            page: 0,
            reference: None,
        })?;
        let pages = self
            .pages
            .iter()
            .map(|page| {
                page.sources
                    .iter()
                    .map(|source| Site {
                        kind: source.kind(),
                        span: source.span(),
                    })
                    .collect()
            })
            .collect();
        serde_json::to_vec(&Map {
            manifest_sha256,
            pages,
        })
        .map_err(|_| Failure {
            reason: Reason::Encoding,
            page: 0,
            reference: None,
        })
    }

    /// 从同一批页块得出实际所需能力。安装时仍须以目标 Host 的真实能力重核。
    pub fn manifest(&self) -> Result<Vec<u8>, Failure> {
        let supported = codec::Host {
            target: self.target,
            capabilities: codec::Capabilities {
                content: true,
                text: true,
                button: true,
                disabled: true,
                loading: true,
                navigate: true,
                parameter: true,
                row: true,
                column: true,
                wrap: true,
                stack: true,
                expanded: true,
                state: true,
                list: true,
                table: matches!(self.target, Target::MacOs | Target::Windows | Target::Linux),
                tree: matches!(self.target, Target::MacOs | Target::Windows | Target::Linux),
                image: true,
                icon: true,
                input: true,
                number_input: self.target == Target::Android,
                picker_input: self.target == Target::MacOs,
                dialog: self.target == Target::MacOs,
                route_result: self.target == Target::MacOs,
                switch_input: true,
                choice_input: true,
                text_form: self.target == Target::MacOs,
                switch_form: self.target == Target::MacOs,
                index_list: true,
            },
            limits: codec::MAX,
        };
        let blocks = self.pages.iter().map(Page::block).collect::<Vec<_>>();
        let stats = codec::verify(&supported, self.target, &blocks)?;
        codec::Manifest {
            version: codec::VERSION,
            target: self.target,
            build_id: self.build_id.to_owned(),
            sdk_abi: self.origin.sdk.abi.clone(),
            theme: self.origin.theme.digest.clone(),
            entry: self.pages[0].references[0],
            required: stats.required,
            pages: self
                .pages
                .iter()
                .map(|p| codec::PageEntry::new(p.route, p.block()))
                .collect(),
        }
        .encode()
    }
}
