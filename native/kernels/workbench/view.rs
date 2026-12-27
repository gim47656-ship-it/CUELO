//! A frame is a prefix stream of elements, properties and content. No app
//! string is interpreted as markup. Only static strings in this binary can
//! name elements, attributes and host bindings. Nulls keep the React child
//! index of the editor and other stateful descendants fixed across frames.
use core::cell::RefCell;

pub(super) struct Tree {
    words: [u32; 4096],
    len: usize,
}

std::thread_local! {
    static FRAME: RefCell<Tree> = const { RefCell::new(Tree { words: [0; 4096], len: 0 }) };
}

impl Tree {
    pub(super) fn render(draw: impl FnOnce(&mut Self)) -> *const u32 {
        FRAME.with_borrow_mut(|frame| {
            frame.len = 0;
            draw(frame);
            frame.push(0);
            frame.words.as_ptr()
        })
    }
    // Repeating the encoder at every node makes cold Wasm compilation
    // considerably more expensive than drawing a frame.
    #[inline(never)]
    fn push(&mut self, n: u32) {
        self.words[self.len] = n;
        self.len += 1;
    }
    fn string(&mut self, value: &'static str) {
        self.push(value.as_ptr() as u32);
        self.push(value.len() as u32);
    }
    #[inline(never)]
    pub(super) fn open(&mut self, tag: &'static str, class: &'static str, props: &'static str) {
        self.push(1);
        self.string(tag);
        self.string(class);
        self.string(props);
    }
    #[inline(never)]
    pub(super) fn component(&mut self, props: &'static str) {
        self.push(2);
        self.string(props);
    }
    #[inline(never)]
    pub(super) fn attr(&mut self, key: &'static str, value: &'static str) {
        self.push(3);
        self.string(key);
        self.string(value);
    }
    pub(super) fn end(&mut self) { self.push(4); }
    #[inline(never)]
    pub(super) fn value(&mut self, field: &'static str) {
        self.push(5);
        self.string(field);
    }
    #[inline(never)]
    pub(super) fn text(&mut self, text: &'static str) {
        self.push(6);
        self.string(text);
    }
    pub(super) fn range(&mut self, start: usize, end: usize) {
        self.push(9);
        self.push(start as u32);
        self.push(end as u32);
    }
    pub(super) fn skip(&mut self) { self.push(7); }
    #[inline(never)]
    pub(super) fn label(&mut self, key: &'static str) {
        self.push(8);
        self.string(key);
    }
    pub(super) fn element(&mut self, tag: &'static str, class: &'static str, props: &'static str, draw: impl FnOnce(&mut Self)) {
        self.open(tag, class, props);
        draw(self);
        self.end();
    }
    pub(super) fn empty(&mut self, tag: &'static str, class: &'static str, props: &'static str) {
        self.open(tag, class, props);
        self.end();
    }
    pub(super) fn provider(&mut self, field: &'static str, draw: impl FnOnce(&mut Self)) {
        self.component(field);
        draw(self);
        self.end();
    }
    #[inline(never)]
    pub(super) fn widget(&mut self, field: &'static str) {
        self.component(field);
        self.end();
    }
}

// A view declares its reactive inputs in adapter order. They are only
// facts, not a mask of DOM nodes: the entire hierarchy is emitted here.
macro_rules! view {
    ($name:ident [$($field:ident),*] |$ui:ident| $body:block) => {
        #[unsafe(no_mangle)]
        pub extern "C" fn $name(bits: u32) -> *const u32 {
            let mut index = 0;
            $(let $field = { index += 1; bits & (1 << (index - 1)) != 0 };)*
            let _ = (bits, &mut index);
            $crate::view::Tree::render(|$ui| $body)
        }
    };
}
