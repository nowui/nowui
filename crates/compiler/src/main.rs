mod generate;
use nowui_compiler::{
    Failure,
    diagnostic::{Kind, json_error},
};
use std::{
    env,
    ffi::{OsStr, OsString},
    fs::File,
    io::Read,
    path::PathBuf,
    process::{Command, ExitCode},
};

const VERSION: &str = env!("CARGO_PKG_VERSION");

// 安装目录为 bin/，Cargo 工作区为 target/<profile>/。
// 只允许读取工具自身的直接依赖，禁止从待检查工程或更上层查找同名包。
fn frontend() -> Result<PathBuf, Failure> {
    let executable = env::current_exe().map_err(|e| Failure::tool(e.to_string()))?;
    let bin = executable
        .parent()
        .ok_or_else(|| Failure::tool("无法定位编译器目录"))?;
    let root = if bin.ends_with("bin") {
        bin.parent()
    } else {
        bin.parent()
            .filter(|dir| dir.ends_with("target"))
            .and_then(|dir| dir.parent())
    }
    .ok_or_else(|| Failure::tool("请将编译器安装到工具目录的 bin 下"))?;
    let entry = root.join("node_modules/@nowui/compiler/dist/api/frontend.js");
    if !entry.is_file() {
        return Err(Failure::tool("工具目录缺少已构建的 @nowui/compiler"));
    }
    Ok(entry)
}

fn read_file(path: &OsStr) -> Result<Vec<u8>, Failure> {
    let mut bytes = Vec::new();
    File::open(path)
        .and_then(|file| file.take(16 * 1024 * 1024 + 1).read_to_end(&mut bytes))
        .map_err(|e| Failure::configuration(e.to_string()))?;
    if bytes.len() > 16 * 1024 * 1024 {
        return Err(Failure::configuration("输入文件超出 16 MiB 预算"));
    }
    Ok(bytes)
}

fn read_plan(path: &OsStr) -> Result<nowui_ir::ApiPlan, Failure> {
    nowui_compiler::read_plan(&read_file(path)?)
}

fn read_scope(path: &OsStr) -> Result<nowui_compiler::candidate::Scope, Failure> {
    serde_json::from_slice(&read_file(path)?)
        .map_err(|e| Failure::configuration(json_error("批准范围", e)))
}

fn write(value: &impl serde::Serialize) -> Result<(), Failure> {
    serde_json::to_writer(std::io::stdout().lock(), value).map_err(|e| Failure::tool(e.to_string()))
}

fn run(args: &[OsString]) -> Result<(), Failure> {
    if args.first().is_some_and(|command| command == "candidate") {
        let [_, plan, scope] = args else {
            return Err(Failure::configuration(
                "用法：nowui-compiler candidate <编译计划> <批准范围>",
            ));
        };
        let plan = read_plan(plan)?;
        let scope = read_scope(scope)?;
        let candidate = nowui_compiler::candidate::project_offline(&plan, &scope)?;
        return write(&candidate);
    }
    if args.first().is_some_and(|command| command == "diff") {
        let evidence = match args {
            [_, before, after, flag, old, new] if flag == "--scopes" => {
                let result = nowui_compiler::evolution::compare_candidates(
                    &read_plan(before)?,
                    &read_scope(old)?,
                    &read_plan(after)?,
                    &read_scope(new)?,
                )?;
                return write(&result);
            }
            [_, _, _] => nowui_compiler::evolution::Evidence::default(),
            [_, _, _, flag, file] if flag == "--evidence" => {
                serde_json::from_slice(&read_file(file)?)
                    .map_err(|e| Failure::configuration(json_error("迁移核对资料", e)))?
            }
            _ => {
                return Err(Failure::configuration(
                    "用法：nowui-compiler diff <上版计划> <目标计划> [--evidence <核对资料> | --scopes <上版批准范围> <目标批准范围>]",
                ));
            }
        };
        let before = read_plan(&args[1])?;
        let after = read_plan(&args[2])?;
        let result = nowui_compiler::evolution::compare(&before, &after, &evidence)
            .map_err(Failure::configuration)?;
        return write(&result);
    }
    if args.first().is_some_and(|command| command == "check") {
        if args.len() != 2 || args[1] != VERSION {
            return Err(Failure::tool("编辑器与 Rust 编译器版本不一致"));
        }
        let mut input = Vec::new();
        std::io::stdin()
            .take(16 * 1024 * 1024 + 1)
            .read_to_end(&mut input)
            .map_err(|err| Failure::tool(err.to_string()))?;
        if input.len() > 16 * 1024 * 1024 {
            return Err(Failure::tool("编译输入超出 16 MiB 预算"));
        }
        let diagnostics = nowui_compiler::check(&input).map_err(Failure::tool)?;
        return write(&diagnostics);
    }
    if args.first().is_some_and(|command| command == "generate") {
        return generate::run(&args[1..]);
    }
    if args.len() != 2 {
        return Err(Failure::configuration(
            "用法：nowui-compiler [--diagnostics=json] <tsconfig.json> <相对入口.ts 或 .tsx>",
        ));
    }
    let source = analyze(args, false)?;
    if std::path::Path::new(&args[1]).extension() == Some(OsStr::new("tsx")) {
        write(&nowui_compiler::client::compile(&source)?)
    } else {
        write(&nowui_compiler::compile(&source)?)
    }
}

fn analyze(args: &[OsString], include_palette: bool) -> Result<Vec<u8>, Failure> {
    // 仅父进程持有写端。即使外层直接终止本进程，前端也能从标准输入收到 EOF。
    let (lifetime, _guard) = std::io::pipe().map_err(|e| Failure::tool(e.to_string()))?;
    let output = Command::new("node")
        .stdin(lifetime)
        .arg(frontend()?)
        .arg(VERSION)
        .args(args)
        .args(include_palette.then_some("--with-palette"))
        .output()
        .map_err(|err| Failure::tool(format!("无法启动 TypeScript 前端：{err}")))?;
    if !output.status.success() {
        // 只有前端明确交付的诊断可以指向源码。进程异常或协议错误属于工具故障。
        if let Ok(failure) = serde_json::from_slice::<Failure>(&output.stdout)
            && !failure.diagnostics.is_empty()
            && matches!(
                (output.status.code(), &failure.kind),
                (Some(1), Kind::Source) | (Some(2), Kind::Configuration | Kind::Tool)
            )
        {
            return Err(failure);
        }
        return Err(Failure::tool(format!(
            "TypeScript 前端异常退出（{}）",
            output.status
        )));
    }
    Ok(output.stdout)
}

fn main() -> ExitCode {
    let args: Vec<_> = env::args_os().skip(1).collect();
    let json = args.first().is_some_and(|arg| arg == "--diagnostics=json");
    match run(&args[usize::from(json)..]) {
        Ok(()) => ExitCode::SUCCESS,
        Err(failure) => {
            if json {
                eprintln!(
                    "{}",
                    serde_json::to_string(&failure).expect("诊断可以序列化")
                );
            } else {
                failure.print();
            }
            match failure.kind {
                Kind::Source => ExitCode::FAILURE,
                Kind::Configuration | Kind::Tool => ExitCode::from(2),
            }
        }
    }
}
