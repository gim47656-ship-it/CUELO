//! Compile trusted integer rules with Rune, lower its typed instructions to a
//! small Wasm module, and provide reference results from the full Rune VM.
//! The compiler and rule source never run on a user's input or network data.
mod lower;

use rune::{Context, Options, Source, Sources, Vm, runtime::budget};
use serde_json::{Value, json};
use std::{env, error::Error, fs, sync::Arc};

type Result<T> = std::result::Result<T, Box<dyn Error>>;

fn compile(text: &str) -> Result<(Vm, Value)> {
    let context = Context::new();
    let mut sources = Sources::new();
    sources.insert(Source::memory(text)?)?;
    let mut options = Options::default();
    options.macros(false);
    options.debug_info(true);
    let unit = rune::prepare(&mut sources)
        .with_context(&context)
        .with_options(&options)
        .build()?;
    // Rune exposes its instruction storage through the serialized Unit. Pin
    // the format and reject new instructions rather than guessing at them.
    let program = serde_json::to_value(&unit)?;
    Ok((Vm::without_runtime(Arc::new(unit)), program))
}

fn samples(vm: &mut Vm, name: &str, count: usize) -> Result<Vec<Value>> {
    let mut pairs = Vec::new();
    let mut check = |args: Vec<i32>| -> Result<()> {
        let values: Vec<_> = args
            .iter()
            .map(|n| rune::Value::from(i64::from(*n)))
            .collect();
        let output = budget::with(2048, || vm.call([name], values)).call()?;
        let n = rune::from_value::<i64>(output)
            .map_err(|error| format!("{name}({args:?}) did not return an integer: {error}"))?;
        pairs.push(json!([args, i32::try_from(n).ok()]));
        Ok(())
    };
    for mask in 0..(1 << count) {
        check((0..count).map(|bit| (mask >> bit) & 1).collect())?;
    }
    // Also exercise non-boolean inputs, out-of-range results and sign changes.
    for k in 0..count {
        for n in [i32::MIN, -1, 2, 3, 4, 5, 7, 8, 15, 60, 1_000_000, i32::MAX] {
            let mut args = vec![1; count];
            args[k] = n;
            check(args)?;
        }
    }
    Ok(pairs)
}

fn main() -> Result<()> {
    let path = env::args().nth(1).ok_or("supply one .rn source file")?;
    let (mut vm, unit) = compile(&fs::read_to_string(path)?)?;
    let (rust, exports) = lower::module(&unit)?;
    let mut functions = Vec::new();
    for (index, (name, arity)) in exports.into_iter().enumerate() {
        let cases = samples(&mut vm, &name, arity)?;
        functions
            .push(json!({"name":name,"arity":arity,"symbol":format!("rule{index}"),"cases":cases}));
    }
    println!("{}", json!({"rust":rust,"functions":functions}));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loops_and_non_numeric_outputs_do_not_ship() {
        for source in [
            "pub fn spin(n) { loop { } }",
            "pub fn text(n) { \"not an action\" }",
        ] {
            let (_, program) = compile(source).unwrap();
            assert!(lower::module(&program).is_err());
        }
    }

    #[test]
    fn checked_numeric_results() {
        let (mut vm, _) = compile("pub fn advance(at) { at + 1 }").unwrap();
        let cases = samples(&mut vm, "advance", 1).unwrap();
        assert!(cases.contains(&json!([[2147483647], null])));
        assert!(cases.contains(&json!([[-1], 0])));
    }
}
