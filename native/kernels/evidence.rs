//! Synchronous evidence kernel. The adapter copies input before calling, and
//! consumes output before the next call. No imports or callbacks into JS.
#[path = "evidence/shell.rs"] mod shell;
#[path = "evidence/program.rs"] mod program;
#[path = "evidence/proof.rs"] mod proof;
#[path = "evidence/flow.rs"] mod flow;
#[path = "evidence/dispatch.rs"] mod dispatch;
#[path = "evidence/github.rs"] mod github;
#[path = "evidence/trail.rs"] mod trail;

use std::cell::RefCell;

#[derive(Default)]
struct Frame { input: Vec<u32>, result: Vec<u32> }
thread_local! { static FRAME: RefCell<Frame> = const { RefCell::new(Frame { input: Vec::new(), result: Vec::new() }) }; }

#[unsafe(no_mangle)]
pub fn reserve(words: usize) -> *mut u32 {
    if words > 1572864 { return std::ptr::null_mut(); }
    FRAME.with_borrow_mut(|frame| {
        if frame.input.len() < words { frame.input.resize(words,0); }
        frame.input.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub fn judge(len: usize, output: usize, status: u32, detail: bool) -> *const u32 {
    FRAME.with_borrow_mut(|Frame { input,result }| {
        result.clear();
        // SAFETY: the input is a fully initialized u32 buffer. Only read it
        // during this borrow; result is a distinct allocation.
        let bytes = unsafe { std::slice::from_raw_parts(input.as_ptr().cast::<u8>(),input.len()*4) };
        if len > 2097152 || output > 4194304 || len+output > bytes.len() || status > 6 { return std::ptr::null(); }
        let Ok(source) = std::str::from_utf8(&bytes[..len]) else { return std::ptr::null() };
        let Ok(text) = std::str::from_utf8(&bytes[len..len+output]) else { return std::ptr::null() };
        if proof::judge(source,text,status,detail,result).is_none() { return std::ptr::null(); }
        result.as_ptr()
    })
}

#[unsafe(no_mangle)]
pub fn reduce(words: usize, live: bool, publication: bool) -> *const u32 {
    FRAME.with_borrow_mut(|Frame { input,result }| {
        result.clear();
        if words > input.len() || flow::reduce(&input[..words],live,publication,result).is_none() { return std::ptr::null(); }
        result.as_ptr()
    })
}

#[unsafe(no_mangle)]
pub fn replay(count: usize, origin: u32, branch: bool, outputs: bool) -> *const u32 {
    FRAME.with_borrow_mut(|Frame { input,result }| {
        result.clear();
        if count > input.len() { return std::ptr::null(); }
        result.push(0);
        flow::replay(&input[..count],origin,branch,outputs,result);
        result[0] = result.len() as u32 - 1;
        result.as_ptr()
    })
}

#[unsafe(no_mangle)]
pub fn link(words: usize, bytes: usize, heads_only: bool) -> *const u32 {
    FRAME.with_borrow_mut(|Frame { input,result }| {
        result.clear();
        let Some((packet,tail)) = input.split_at_checked(words) else { return std::ptr::null() };
        if bytes > tail.len()*4 { return std::ptr::null(); }
        // SAFETY: the checked byte prefix is within the initialized input;
        // strings and inline descriptors live throughout this call.
        let data = unsafe { std::slice::from_raw_parts(tail.as_ptr().cast::<u8>(),bytes) };
        let Ok(strings) = std::str::from_utf8(data) else { return std::ptr::null() };
        if trail::link(packet,strings,heads_only,result).is_none() { return std::ptr::null(); }
        result.as_ptr()
    })
}
