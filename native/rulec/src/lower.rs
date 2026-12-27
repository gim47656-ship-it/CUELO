use super::{Result, Value};
use std::fmt::Write;

// The interpreter is useful for verifying source semantics, but pulling its
// parser, allocator and full VM into every WebView would dwarf these rules.
// Keep only callers' signed integers and the temporary boolean expressions.
const PRELUDE: &str = r#"#![no_std]
#![allow(dead_code)]
#[panic_handler] fn panic(_: &core::panic::PanicInfo) -> ! { core::arch::wasm32::unreachable() }
#[derive(Clone,Copy,PartialEq)] enum Word { Empty, Int(i64), Bool(bool) }
use Word::*;
impl Word {
  fn int(self) -> Option<i64> { if let Int(n)=self { Some(n) } else { None } }
  fn boolean(self) -> Option<bool> { if let Bool(v)=self { Some(v) } else { None } }
}
"#;

fn index(x: &Value) -> Result<usize> {
    Ok(usize::try_from(
        x.as_u64().ok_or("expected instruction index")?,
    )?)
}

fn binary(op: &str, left: &str, right: &str) -> Result<String> {
    let a = format!("{left}.int()?");
    let b = format!("{right}.int()?");
    Ok(match op {
        "Eq" => format!("Bool({left} == {right})"),
        "Neq" => format!("Bool({left} != {right})"),
        "Lt" => format!("Bool({a} < {b})"),
        "Le" => format!("Bool({a} <= {b})"),
        "Gt" => format!("Bool({a} > {b})"),
        "Ge" => format!("Bool({a} >= {b})"),
        "Add" => format!("Int({a}.checked_add({b})?)"),
        "Sub" => format!("Int({a}.checked_sub({b})?)"),
        "Mul" => format!("Int({a}.checked_mul({b})?)"),
        "BitAnd" => format!("Int({a} & {b})"),
        "BitOr" => format!("Int({a} | {b})"),
        "BitXor" => format!("Int({a} ^ {b})"),
        _ => return Err(format!("unsupported Rune operator {op}").into()),
    })
}

fn function(rust: &mut String, id: usize, argc: usize, start: usize, code: &[Value]) -> Result<()> {
    let slots = index(&code[0]["Allocate"]["size"])?;
    if !(1..=6).contains(&argc) || !(argc..=128).contains(&slots) || code.len() > 2048 {
        return Err("rule exceeds argument, stack or instruction limit".into());
    }
    let params = (0..argc)
        .map(|i| format!("a{i}:i32"))
        .collect::<Vec<_>>()
        .join(",");
    writeln!(
        rust,
        "#[unsafe(no_mangle)] pub extern \"C\" fn rule{id}({params}) -> f64 {{"
    )?;
    writeln!(
        rust,
        "let run=|| -> Option<i64> {{ let mut r=[Empty;{slots}];"
    )?;
    for n in 0..argc {
        writeln!(rust, "r[{n}]=Int(i64::from(a{n}));")?;
    }
    writeln!(rust, "let mut pc = {}; loop {{ match pc {{", start + 1)?;
    let reg = |offset: &Value| -> Result<String> {
        let i = index(offset)?;
        if i >= slots {
            return Err("invalid register".into());
        }
        Ok(format!("r[{i}]"))
    };
    for (i, ins) in code.iter().enumerate().skip(1) {
        let (kind, arg) = ins
            .as_object()
            .filter(|v| v.len() == 1)
            .and_then(|v| v.iter().next())
            .ok_or("unsupported Rune instruction format")?;
        let pc = start + i;
        let next = pc + 1;
        let addr = |key: &str| reg(&arg[key]["offset"]);
        write!(rust, "{pc} => {{")?;
        match kind.as_str() {
            "Jump" | "JumpIf" | "JumpIfNot" => {
                let jump = index(&arg["jump"])?;
                if jump <= pc || jump >= start + code.len() {
                    return Err(
                        "only forward branches within the same function are supported".into(),
                    );
                }
                if kind == "Jump" {
                    write!(rust, "pc={jump};")?;
                } else {
                    let invert = if kind == "JumpIfNot" { "!" } else { "" };
                    write!(
                        rust,
                        "pc=if {invert}{}.boolean()? {{ {jump} }} else {{ {next} }};",
                        addr("cond")?
                    )?;
                }
            }
            "Return" => write!(rust, "return {}.int();", addr("addr")?)?,
            // Only primitive values are allowed. No destructors or references.
            "Drop" => write!(rust, "pc={next};")?,
            other => {
                let value = match other {
                    "Store" => {
                        let v = &arg["value"];
                        if let Some(n) = v["Integer"].as_i64() {
                            format!("Int({n})")
                        } else if let Some(b) = v["Bool"].as_bool() {
                            format!("Bool({b})")
                        } else {
                            return Err(
                                "only signed integer and boolean literals are supported".into()
                            );
                        }
                    }
                    "Move" | "Copy" => addr("addr")?,
                    "Neg" => format!("Int({}.int()?.checked_neg()?)", addr("addr")?),
                    "Not" => format!("Bool(!{}.boolean()?)", addr("addr")?),
                    "Op" | "Arithmetic" | "Bitwise" => binary(
                        arg["op"].as_str().ok_or("missing operator")?,
                        &addr("a")?,
                        &addr("b")?,
                    )?,
                    _ => return Err(format!("unsupported Rune instruction {other}").into()),
                };
                write!(rust, "{}={value};pc={next};", reg(&arg["out"])?)?;
            }
        }
        writeln!(rust, "}}")?;
    }
    writeln!(
        rust,
        "_=>return None }} }} }}; run().and_then(|x| i32::try_from(x).ok()).map_or(f64::NAN, f64::from) }}"
    )?;
    Ok(())
}

type Exports = Vec<(String, usize)>;

pub(super) fn module(unit: &Value) -> Result<(String, Exports)> {
    let code = unit["storage"]["instructions"]
        .as_array()
        .ok_or("missing instructions")?;
    let mut functions = Vec::new();
    for (hash, meta) in unit["functions"].as_object().ok_or("missing functions")? {
        let offset = &meta["Offset"];
        let path = &unit["debug"]["functions"][hash]["path"];
        if path.as_array().map(Vec::len) != Some(1) || offset["call"] != "Immediate" {
            return Err("expected top-level, synchronous functions".into());
        }
        let name = path[0]["Str"].as_str().ok_or("unnamed rule")?;
        if !name.starts_with(|c: char| c.is_ascii_alphabetic())
            || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
        {
            return Err("expected an ASCII rule name".into());
        }
        functions.push((
            index(&offset["offset"])?,
            name.to_owned(),
            index(&offset["args"])?,
        ));
    }
    functions.sort_unstable();
    if functions.is_empty() || functions[0].0 != 0 {
        return Err("no entry point".into());
    }
    let mut rust = String::from(PRELUDE);
    let mut exports = Vec::new();
    for (id, (start, name, argc)) in functions.iter().enumerate() {
        let end = functions.get(id + 1).map_or(code.len(), |f| f.0);
        if *start >= end || end > code.len() {
            return Err("invalid function span".into());
        }
        function(&mut rust, id, *argc, *start, &code[*start..end])?;
        exports.push((name.clone(), *argc));
    }
    Ok((rust, exports))
}
