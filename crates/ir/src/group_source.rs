//! 计划保留文件间的导入边。逐名绑定和别名仍由 TypeScript 前端核实。
use crate::{Assembly, ImportSite, OperationGroup, Package, SourceSpan};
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

impl ImportSite {
    /// 校验已解析导入的路径。包内相对路径须精确指向记录的源码。
    pub fn matches_provider(&self, provider: &Package) -> bool {
        if self.provider_id != provider.id || self.span.start >= self.span.end {
            return false;
        }
        if self.consumer_id == provider.id {
            if !self.specifier.starts_with("./") && !self.specifier.starts_with("../") {
                return false;
            }
            let Some(relative) = self.specifier.strip_suffix(".js") else {
                return false;
            };
            let mut path: Vec<_> = self.span.file.split('/').collect();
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
            return self
                .target
                .strip_suffix(".ts")
                .is_some_and(|target| path.into_iter().eq(target.split('/')));
        }
        self.specifier
            .strip_prefix(&provider.name)
            .and_then(|s| s.strip_prefix('/'))
            .is_some_and(local)
    }
}

fn module_file(root: &str, file: &str) -> bool {
    file.strip_prefix(root)
        .and_then(|path| path.strip_prefix('/'))
        .is_some_and(|path| local(path) && path.ends_with(".ts") && !path.ends_with(".d.ts"))
}

fn reachable<'a>(
    mut pending: Vec<&'a str>,
    edges: &HashMap<&'a str, Vec<&'a str>>,
) -> HashSet<&'a str> {
    let mut seen = HashSet::new();
    while let Some(file) = pending.pop() {
        if seen.insert(file)
            && let Some(next) = edges.get(file)
        {
            pending.extend(next);
        }
    }
    seen
}

impl Assembly {
    /// 对已选集合核实公开入口和每个成员的文件来源。调用方另核选用位置及成员身份。
    pub fn check_group_source<'a>(
        &'a self,
        group: &'a OperationGroup,
    ) -> Result<&'a Package, (&'a SourceSpan, &'static str)> {
        let selected = group
            .selected_at
            .as_ref()
            .ok_or((&group.span, "操作集合未选用"))?;
        let mut modules = self.modules.iter().filter(|m| m.id == group.module_id);
        let module = modules.next().ok_or((&group.span, "没有操作所属模块"))?;
        let root = module_dir(module).ok_or((&group.span, "缺少模块清单来源"))?;
        if modules.next().is_some() || !module_file(root, &group.span.file) {
            return Err((&group.span, "无法核实选用集合的模块来源"));
        }

        let mut exports = HashMap::new();
        let mut exported_by = HashMap::new();
        let mut imports = Vec::new();
        for site in &self.imports {
            let from = site.span.file.as_str();
            let to = site.target.as_str();
            if site.consumer_id != module.id
                || !site.matches_provider(module)
                || !module_file(root, from)
                || !module_file(root, to)
            {
                continue;
            }
            if site.reexport {
                exports.entry(from).or_insert_with(Vec::new).push(to);
                exported_by.entry(to).or_insert_with(Vec::new).push(from);
            } else if from == group.span.file && site.span.end <= group.span.start {
                imports.push(to);
            }
        }

        // 从集合反查可能导出它的文件。同一入口存在混合角色时不能只挑有利的导入。
        let entries = reachable(vec![&group.span.file], &exported_by);
        let mut found = false;
        for site in &self.imports {
            if site.consumer_id != self.project.id
                || site.span.file != self.application.span.file
                || !entries.contains(site.target.as_str())
            {
                continue;
            }
            if site.reexport
                || site.specifier.contains(char::is_whitespace)
                || !site.matches_provider(module)
                || site.span.end > self.application.span.start
                || !site
                    .specifier
                    .strip_prefix(&module.name)
                    .is_some_and(|path| path == "/api" || path.starts_with("/api/"))
            {
                return Err((
                    &site.span,
                    "操作集合须由应用从同一模块的有效公开 API 入口导入",
                ));
            }
            found = true;
        }
        if !found {
            return Err((
                selected,
                "需要应用从所属模块的公开 API 入口直接导入操作集合",
            ));
        }

        // 成员首跳必须是集合文件直接导入，后续只允许模块内重导出。
        let sources = reachable(imports, &exports);
        for member in &group.members {
            let file = &member.declaration.file;
            if file != &group.span.file && !sources.contains(file.as_str()) {
                return Err((&member.span, "无法由所属模块的真实声明核实操作目标"));
            }
        }
        Ok(module)
    }
}
