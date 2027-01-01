//! 仅处理宿主已批准的一条原字段文本流。每次推送和结束时由宿主重取批准。
//! 按 Unicode 标量精确匹配，只跳过明确列出的字符，不折叠大小写或规范化。
//! 一个重叠区间输出一个 *，仅相邻的区间分别遮蔽。
#![forbid(unsafe_code)]

use std::{
    collections::{BTreeMap, BTreeSet, VecDeque},
    ops::Range,
};
use uuid::Uuid;
use zeroize::Zeroize;

#[cfg(test)]
mod tests;

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Approval {
    pub field_id: Uuid,
    pub vocabulary_version: Uuid,
    pub rules_version: Uuid,
}

#[derive(Clone, Copy)]
pub struct Limits {
    /// 词条和忽略字符原文的 UTF-8 字节总和。
    pub policy_bytes: usize,
    pub input_bytes: usize,
    /// 尚未确认的原文长度，包括不完整的 UTF-8 字符。
    pub pending_bytes: usize,
    /// 整条流允许尝试的词表节点转移总数，包括不匹配的尝试。
    pub transitions: usize,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Error {
    InvalidPolicy,
    Rejected,
    InvalidUtf8,
    Limit,
    Stopped,
}

#[derive(Default)]
struct Node {
    next: BTreeMap<char, usize>,
    terminal: bool,
}

pub struct Policy {
    approval: Approval,
    ignored: BTreeSet<char>,
    nodes: Vec<Node>,
    limits: Limits,
}

impl Policy {
    /// 由受信宿主编译一次，多条独立流可共享同一不可变词表。
    pub fn compile(
        approval: Approval,
        words: &[&str],
        ignored: &[char],
        limits: Limits,
    ) -> Result<Self, Error> {
        if approval.field_id.is_nil()
            || approval.vocabulary_version.is_nil()
            || approval.rules_version.is_nil()
            || words.is_empty()
        {
            return Err(Error::InvalidPolicy);
        }
        let mut remaining = limits.policy_bytes;
        for bytes in ignored
            .iter()
            .map(|c| c.len_utf8())
            .chain(words.iter().map(|w| w.len()))
        {
            if bytes == 0 {
                return Err(Error::InvalidPolicy);
            }
            remaining = remaining.checked_sub(bytes).ok_or(Error::Limit)?;
        }
        let ignored: BTreeSet<_> = ignored.iter().copied().collect();
        let mut nodes = vec![Node::default()];
        for word in words {
            let mut node = 0;
            for c in word.chars().filter(|c| !ignored.contains(c)) {
                let new = nodes.len();
                node = *nodes[node].next.entry(c).or_insert(new);
                if node == new {
                    nodes.push(Node::default());
                }
            }
            if node == 0 {
                return Err(Error::InvalidPolicy);
            }
            nodes[node].terminal = true;
        }
        Ok(Self {
            approval,
            ignored,
            nodes,
            limits,
        })
    }

    pub fn stream(&self) -> Stream<'_> {
        Stream {
            policy: self,
            state: Some(State::default()),
        }
    }
}

pub struct Stream<'a> {
    policy: &'a Policy,
    state: Option<State>,
}

impl Stream<'_> {
    /// 仅交付已确认的前缀。出错即丢弃待判内容，不能用后续片段恢复。
    pub fn push(&mut self, approval: Approval, chunk: &[u8]) -> Result<String, Error> {
        let mut state = self.state.take().ok_or(Error::Stopped)?;
        if approval != self.policy.approval {
            return Err(Error::Rejected);
        }
        if chunk.len() > self.policy.limits.input_bytes - state.bytes {
            return Err(Error::Limit);
        }
        let mut output = String::new();
        for &byte in chunk {
            state.bytes += 1;
            if let Some(c) = state.scalar(byte)? {
                state.advance(self.policy, c, &mut output)?;
            }
            if state.bytes - state.released_bytes > self.policy.limits.pending_bytes {
                return Err(Error::Limit);
            }
        }
        self.state = Some(state);
        Ok(output)
    }

    /// 只有可信输入确已结束时才调用。中断应直接丢弃该流。
    pub fn finish(self, approval: Approval) -> Result<String, Error> {
        let mut state = self.state.ok_or(Error::Stopped)?;
        if approval != self.policy.approval {
            return Err(Error::Rejected);
        }
        if state.fragment_len != 0 {
            return Err(Error::InvalidUtf8);
        }
        let mut output = String::new();
        state.release(state.bytes, &mut output)?;
        Ok(output)
    }
}

#[derive(Default)]
struct State {
    bytes: usize,
    released_bytes: usize,
    fragment: [u8; 4],
    fragment_len: usize,
    pending: VecDeque<char>,
    // 每个候选保留原文字节起点和词表节点，按起点升序。
    active: Vec<(usize, usize)>,
    hits: VecDeque<Range<usize>>,
    steps: usize,
}

impl Drop for State {
    fn drop(&mut self) {
        self.fragment.zeroize();
        for c in &mut self.pending {
            c.zeroize();
        }
    }
}

impl State {
    fn scalar(&mut self, byte: u8) -> Result<Option<char>, Error> {
        if self.fragment_len == 0 && byte.is_ascii() {
            return Ok(Some(char::from(byte)));
        }
        self.fragment[self.fragment_len] = byte;
        self.fragment_len += 1;
        match std::str::from_utf8(&self.fragment[..self.fragment_len]) {
            Ok(text) => {
                let scalar = text.chars().next();
                self.fragment.zeroize();
                self.fragment_len = 0;
                Ok(scalar)
            }
            Err(e) if e.error_len().is_none() && self.fragment_len < 4 => Ok(None),
            Err(_) => Err(Error::InvalidUtf8),
        }
    }

    fn advance(&mut self, policy: &Policy, c: char, output: &mut String) -> Result<(), Error> {
        self.pending.push_back(c);
        if !policy.ignored.contains(&c) {
            self.active.push((self.bytes - c.len_utf8(), 0));
            if self.active.len() > policy.limits.transitions - self.steps {
                return Err(Error::Limit);
            }
            self.steps += self.active.len();
            let mut earliest = None;
            self.active.retain_mut(|(start, node)| {
                let Some(&next) = policy.nodes[*node].next.get(&c) else {
                    return false;
                };
                *node = next;
                if policy.nodes[next].terminal && earliest.is_none() {
                    earliest = Some(*start);
                }
                !policy.nodes[next].next.is_empty()
            });
            // 同一个终点只保留最长命中。新命中也可能把多个旧区间连成一个。
            if let Some(mut start) = earliest {
                while let Some(previous) = self.hits.back().filter(|r| r.end > start) {
                    start = start.min(previous.start);
                    self.hits.pop_back();
                }
                self.hits.push_back(start..self.bytes);
            }
        }
        let safe = self.active.first().map_or(self.bytes, |(start, _)| *start);
        self.release(safe, output)
    }

    fn release(&mut self, safe: usize, output: &mut String) -> Result<(), Error> {
        while self.released_bytes < safe {
            let c = self.pending.front_mut().ok_or(Error::Stopped)?;
            match self.hits.front() {
                Some(hit) if hit.start == self.released_bytes => output.push('*'),
                Some(hit) if hit.start < self.released_bytes => {}
                _ => output.push(*c),
            }
            self.released_bytes += c.len_utf8();
            c.zeroize();
            self.pending.pop_front();
            if self
                .hits
                .front()
                .is_some_and(|hit| hit.end == self.released_bytes)
            {
                self.hits.pop_front();
            }
        }
        Ok(())
    }
}
