use nowui_compiler::{Failure, diagnostic::Kind};
use std::{
    env,
    ffi::{OsStr, OsString},
    fs::File,
    io::Read,
    path::Path,
    process::{Command, ExitCode},
};

fn read_plan(path: &OsStr) -> Result<nowui_ir::ApiPlan, Failure> {
    let mut bytes = Vec::new();
    File::open(path)
        .and_then(|file| file.take(16 * 1024 * 1024 + 1).read_to_end(&mut bytes))
        .map_err(|e| Failure::configuration(e.to_string()))?;
    if bytes.len() > 16 * 1024 * 1024 {
        return Err(Failure::configuration("计划超出 16 MiB 预算"));
    }
    nowui_compiler::read_plan(&bytes).map_err(Failure::configuration)
}

fn write(value: &impl serde::Serialize) -> Result<(), Failure> {
    serde_json::to_writer(std::io::stdout().lock(), value).map_err(|e| Failure::tool(e.to_string()))
}

fn run(args: &[OsString]) -> Result<(), Failure> {
    if args.len() == 3 && args[0] == "diff" {
        let before = read_plan(&args[1])?;
        let after = read_plan(&args[2])?;
        return write(&nowui_compiler::evolution::compare(&before, &after));
    }
    if args.len() == 1 && args[0] == "check" {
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
    if args.len() != 2 {
        return Err(Failure::configuration(
            "用法：nowui-compiler [--diagnostics=json] <tsconfig.json> <相对入口.ts>",
        ));
    }
    let frontend =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/compiler/dist/api/frontend.js");
    let output = Command::new("node")
        .arg(frontend)
        .args(args)
        .output()
        .map_err(|err| Failure::tool(format!("无法启动 TypeScript 前端：{err}")))?;
    if !output.status.success() {
        // 只有前端明确交付的诊断可以指向源码。进程异常或协议错误属于工具故障。
        if let Ok(failure) = serde_json::from_slice::<Failure>(&output.stdout)
            && !failure.diagnostics.is_empty()
        {
            return Err(failure);
        }
        let detail = String::from_utf8_lossy(&output.stderr);
        return Err(Failure::tool(format!(
            "TypeScript 前端异常退出（{}） {detail}",
            output.status
        )));
    }
    write(&nowui_compiler::compile(&output.stdout)?)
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
