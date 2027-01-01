//! 首批静态页块。引用编号由同一份已验证清单分配，0 保留。
//! 调用前必须核对端别、原构建、实际字节摘要及映射。本层不执行动作或创建实例。
mod codec;
pub use codec::{encode, verify};

pub const VERSION: u16 = 1;
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Target {
    MacOs,
    Windows,
    Linux,
    Ios,
    Android,
    HarmonyOs,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct Capabilities {
    pub content: bool,
    pub text: bool,
    pub button: bool,
    pub disabled: bool,
    pub loading: bool,
    pub navigate: bool,
    pub parameter: bool,
}
#[derive(Debug)]
pub struct Page {
    pub page: u32,
    pub content: u32,
    pub body: Body,
}
#[derive(Debug)]
pub enum Body {
    Texts(Vec<Text>),
    Button(Button),
    Parameter {
        reference: u32,
        parameter: u32,
        name: String,
    },
}
#[derive(Debug)]
pub struct Text {
    pub reference: u32,
    pub value: String,
}
#[derive(Debug)]
pub struct Button {
    pub reference: u32,
    pub value: String,
    pub options: Vec<Setting>,
    pub disabled: bool,
    pub loading: bool,
    pub navigation: u32,
    pub target: u32,
    pub argument: u32,
    pub name: String,
    pub argument_value: String,
}
#[derive(Clone, Copy, Debug)]
pub struct Setting {
    pub reference: u32,
    pub property: Property,
    pub value: bool,
}
#[derive(Clone, Copy, Debug)]
pub enum Property {
    Disabled,
    Loading,
}

/// 每页按页、根内容、正文次序的独立清单。导航目标是交叉引用，不再占一个来源。
pub struct Block<'a> {
    pub bytes: &'a [u8],
    pub references: &'a [u32],
}
pub struct Host {
    pub target: Target,
    pub capabilities: Capabilities,
    pub limits: Limits,
}
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    pub page_bytes: usize,
    pub total_bytes: usize,
    pub strings: usize,
    pub text_bytes: usize,
    pub nodes: usize,
    pub depth: usize,
    pub scratch_bytes: usize,
}
pub const MAX: Limits = Limits {
    page_bytes: 65536,
    total_bytes: 131072,
    strings: 256,
    text_bytes: 49152,
    nodes: 512,
    depth: 4,
    scratch_bytes: 8192,
};
#[derive(Debug, PartialEq, Eq)]
pub enum Reason {
    Version,
    Target,
    Size,
    Budget,
    Encoding,
    Instruction,
    Capability,
    Reference,
    Navigation,
    Options,
}
#[derive(Debug, PartialEq, Eq)]
pub struct Failure {
    pub reason: Reason,
    pub page: usize,
    pub reference: Option<u32>,
}
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Verified {
    pub pages: usize,
    pub bytes: usize,
    pub nodes: usize,
    pub depth: usize,
    pub scratch_bytes: usize,
}

#[cfg(test)]
mod tests;
