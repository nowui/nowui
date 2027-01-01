use super::{CheckedPlan, File, Plan};
use nowui_ir::{SourceSpan, digest_bytes};
use serde::Serialize;

#[derive(Debug, Serialize)]
pub(super) struct Site {
    kind: &'static str,
    start: usize,
    end: usize,
    span: SourceSpan,
}

impl File {
    pub(super) fn new(path: impl Into<String>, contents: impl Into<String>) -> Self {
        Self {
            path: path.into(),
            contents: contents.into(),
            sites: Vec::new(),
        }
    }

    pub(super) fn mark(&mut self, kind: &'static str, span: &SourceSpan, text: &str) {
        let start = self.contents.len();
        self.contents.push_str(text);
        self.sites.push(Site {
            kind,
            start,
            end: self.contents.len(),
            span: span.clone(),
        });
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Map<'a> {
    build_id: &'a str,
    target: &'static str,
    files: Vec<Entry<'a>>,
}

#[derive(Serialize)]
struct Entry<'a> {
    path: &'a str,
    sha256: String,
    sites: &'a [Site],
}

/// 同次生成的完整工程。源码映射只由这些文件的实际字节与位置生成。
#[derive(Debug)]
pub struct Project {
    build_id: String,
    target: &'static str,
    files: Vec<File>,
}

impl Project {
    pub(super) fn new(plan: &CheckedPlan, mut files: Vec<File>) -> Self {
        let (build_id, target) = match plan.plan() {
            Plan::WebDocument { build_id, .. } => {
                files.extend([
                    File::new(
                        "next.config.mjs",
                        include_str!("../../templates/browser/next.config.mjs"),
                    ),
                    File::new(
                        "package.json",
                        include_str!("../../templates/browser/package.json"),
                    ),
                    File::new(
                        "pnpm-lock.yaml",
                        include_str!("../../templates/browser/pnpm-lock.yaml"),
                    ),
                    File::new(
                        "pnpm-workspace.yaml",
                        include_str!("../../templates/browser/pnpm-workspace.yaml"),
                    ),
                ]);
                (build_id, "browser")
            }
            Plan::AppNavigation { build_id, .. } => (build_id, "wechat"),
        };

        files.sort_unstable_by(|a, b| a.path.cmp(&b.path));
        Self {
            build_id: build_id.to_owned(),
            target,
            files,
        }
    }

    pub fn files(&self) -> &[File] {
        &self.files
    }

    /// 工具侧映射。生成区间是 UTF-8 字节，原位置沿用 TS 的 UTF-16 码元。
    pub fn source_map(&self) -> Result<Vec<u8>, String> {
        let files = self
            .files
            .iter()
            .map(|f| {
                Ok(Entry {
                    path: &f.path,
                    sha256: digest_bytes(f.contents.as_bytes())?,
                    sites: &f.sites,
                })
            })
            .collect::<Result<_, String>>()?;
        serde_json::to_vec(&Map {
            build_id: &self.build_id,
            target: self.target,
            files,
        })
        .map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repeated_literals_use_each_original_site_and_emitted_byte_range() {
        let mut file = File::new("page.jsx", "甲");
        for start in [3, 9] {
            let span = SourceSpan {
                file: "page.tsx".into(),
                start,
                end: start + 2,
            };
            file.mark("text", &span, "🌿");
        }
        let [first, second] = file.sites.as_slice() else {
            panic!()
        };
        assert_eq!((first.start, first.end, first.span.start), (3, 7, 3));
        assert_eq!((second.start, second.end, second.span.start), (7, 11, 9));
        assert_eq!(&file.contents[second.start..second.end], "🌿");
    }
}
