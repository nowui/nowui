use std::{
    env,
    fs::File,
    io::Read,
    path::Path,
    process::{Command, ExitCode, Stdio},
};

fn read_plan(path: &std::ffi::OsStr) -> Result<nowui_ir::ApiPlan, String> {
    let mut bytes = Vec::new();
    File::open(path)
        .map_err(|e| e.to_string())?
        .take(16 * 1024 * 1024 + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() > 16 * 1024 * 1024 {
        return Err("计划超出 16 MiB 预算".into());
    }
    nowui_compiler::read_plan(&bytes)
}

fn run() -> Result<(), String> {
    let args: Vec<_> = env::args_os().skip(1).collect();
    if args.len() == 3 && args[0] == "diff" {
        let before = read_plan(&args[1])?;
        let after = read_plan(&args[2])?;
        let result = nowui_compiler::evolution::compare(&before, &after);
        return serde_json::to_writer(std::io::stdout().lock(), &result).map_err(|e| e.to_string());
    }
    if args.len() == 1 && args[0] == "check" {
        let mut input = Vec::new();
        std::io::stdin()
            .take(16 * 1024 * 1024 + 1)
            .read_to_end(&mut input)
            .map_err(|err| err.to_string())?;
        if input.len() > 16 * 1024 * 1024 {
            return Err("编译输入超出 16 MiB 预算".into());
        }
        let diagnostics = nowui_compiler::check(&input)?;
        return serde_json::to_writer(std::io::stdout().lock(), &diagnostics)
            .map_err(|e| e.to_string());
    }
    if args.len() != 2 {
        return Err("用法：nowui-compiler <tsconfig.json> <相对入口.ts>".into());
    }
    let frontend =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/compiler/dist/api/frontend.js");
    if !frontend.is_file() {
        return Err("请先运行 pnpm --filter @nowui/compiler run build".into());
    }
    let output = Command::new("node")
        .arg(frontend)
        .args(args)
        .stderr(Stdio::inherit())
        .output()
        .map_err(|err| format!("无法启动 TypeScript 前端：{err}"))?;
    if !output.status.success() {
        return Err("TypeScript 前端未通过，未生成 API 计划".into());
    }
    let plan = nowui_compiler::compile(&output.stdout)?;
    serde_json::to_writer(std::io::stdout().lock(), &plan).map_err(|e| e.to_string())
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("{message}");
            ExitCode::FAILURE
        }
    }
}
