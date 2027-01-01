//! 计划尚未通过语义核对。仅保留由入口沿实际导入可达的工程位置，不读取文件系统。
use super::Diagnostic;
use nowui_ir::{Assembly, ImportSite, Package};
use std::collections::{HashMap, HashSet};

fn local(path: &str) -> bool {
    !path.contains(['\\', ':', '?', '#', '%'])
        && !path.contains(char::is_control)
        && path
            .split('/')
            .all(|part| !matches!(part, "" | "." | ".." | "node_modules"))
}

fn module_dir(package: &Package) -> Option<&str> {
    let base = package.manifest.strip_suffix("/package.json")?;
    // 工作区模块可位于应用的上级目录，但包内路径不能再越出该目录。
    local(base.trim_start_matches("../")).then_some(base)
}

pub(crate) fn imported(site: &ImportSite, provider: &Package) -> bool {
    if site.span.start >= site.span.end {
        return false;
    }
    if site.consumer_id == provider.id {
        if !site.specifier.starts_with("./") && !site.specifier.starts_with("../") {
            return false;
        }
        let Some(relative) = site.specifier.strip_suffix(".js") else {
            return false;
        };
        let mut path: Vec<_> = site.span.file.split('/').collect();
        path.pop();
        for part in relative.split('/') {
            match part {
                "." => {}
                ".." if path.last().is_some_and(|dir| *dir != "..") => {
                    path.pop();
                }
                ".." | "" => return false,
                _ => path.push(part),
            }
        }
        return site
            .target
            .strip_suffix(".ts")
            .is_some_and(|target| path.into_iter().eq(target.split('/')));
    }
    site.specifier
        .strip_prefix(&provider.name)
        .and_then(|s| s.strip_prefix('/'))
        .is_some_and(local)
}

pub(crate) fn files(assembly: &Assembly) -> HashSet<&str> {
    let mut files = HashSet::from(["src/main.ts", "package.json"]);
    let modules: HashMap<_, _> = assembly
        .modules
        .iter()
        .filter_map(|m| Some((m.id.as_str(), (m, module_dir(m)?))))
        .collect();
    let mut imports = HashMap::new();
    for site in &assembly.imports {
        imports
            .entry((site.consumer_id.as_str(), site.span.file.as_str()))
            .or_insert_with(Vec::new)
            .push(site);
    }
    let project = assembly.project.id.as_str();
    let mut pending = vec![(project, "src/main.ts")];
    while let Some(origin) = pending.pop() {
        for site in imports.remove(&origin).unwrap_or_default() {
            let provider = site.provider_id.as_str();
            let target = site.target.as_str();
            let (package, path) = if provider == project {
                if origin.0 != project {
                    continue;
                }
                (&assembly.project, target)
            } else {
                let Some(&(module, base)) = modules.get(provider) else {
                    continue;
                };
                let Some(path) = target.strip_prefix(base).and_then(|p| p.strip_prefix('/')) else {
                    continue;
                };
                (module, path)
            };
            if imported(site, package)
                && local(path)
                && path.ends_with(".ts")
                && !path.ends_with(".d.ts")
                && files.insert(target)
            {
                if provider != project {
                    files.insert(&package.manifest);
                }
                pending.push((provider, target));
            }
        }
    }
    files
}

impl Diagnostic {
    pub(super) fn restrict_paths(&mut self, assembly: &Assembly) {
        self.keep_sources(&files(assembly));
    }

    fn keep_sources(&mut self, files: &HashSet<&str>) {
        if let Some(span) = &self.span
            && (span.start >= span.end || !files.contains(span.file.as_str()))
        {
            self.span = None;
            self.point = None;
        }
        for item in &mut self.related {
            item.keep_sources(files);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::diagnostic::error;
    use nowui_ir::{Application, SourceSpan};

    fn span(file: &str) -> SourceSpan {
        SourceSpan {
            file: file.into(),
            start: 1,
            end: 2,
        }
    }

    fn package(id: &str, manifest: &str) -> Package {
        Package {
            id: id.into(),
            name: id.into(),
            manifest: manifest.into(),
            version: "1".into(),
        }
    }

    #[test]
    fn only_reachable_module_sources_survive_in_nested_diagnostics() {
        let entry = span("src/main.ts");
        let link = ImportSite {
            consumer_id: "app".into(),
            provider_id: "lib".into(),
            specifier: "lib/api".into(),
            target: "../lib/api.ts".into(),
            reexport: false,
            span: entry.clone(),
        };
        let dependency = ImportSite {
            consumer_id: "lib".into(),
            provider_id: "lib".into(),
            specifier: "./types.js".into(),
            target: "../lib/types.ts".into(),
            reexport: false,
            span: span(&link.target),
        };
        let mut assembly = Assembly {
            project: package("app", "package.json"),
            application: Application {
                id: "root".into(),
                span: entry.clone(),
            },
            modules: vec![package("lib", "../lib/package.json")],
            imports: vec![dependency, link],
            groups: vec![],
            sdk_version: String::new(),
            sdk_abi: String::new(),
        };
        let mut root = error(&entry, "入口");
        let mut origin = error(&span("../lib/types.ts"), "声明");
        for file in [
            "/outside.ts",
            "../lib/other.ts",
            "../lib/../outside.ts",
            "C:\\outside.ts",
            "src/unknown.ts",
        ] {
            origin.related.push(*error(&span(file), "来源"));
        }
        root.related.push(*origin);
        root.restrict_paths(&assembly);
        assert_eq!(root.span.as_ref(), Some(&entry));
        assembly.imports[0].target = "../lib/other.ts".into();
        assert!(!files(&assembly).contains("../lib/other.ts"));
        assert_eq!(root.related[0].span, Some(span("../lib/types.ts")));
        assert!(
            root.related[0]
                .related
                .iter()
                .all(|item| item.span.is_none())
        );
    }
}
