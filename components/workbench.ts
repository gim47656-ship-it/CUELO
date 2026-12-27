import { jsx, jsxs } from "react/jsx-runtime";
import { Fragment, type Attributes, type ComponentPropsWithRef, type ElementType, type JSX, type ReactNode } from "react";
import { workbench } from "@/lib/native/workbench";

type AttributesWithData = Attributes & { [key: `data-${string}`]: unknown };
export function dom<Tag extends keyof JSX.IntrinsicElements>(props: JSX.IntrinsicElements[Tag] & AttributesWithData) {
  return props;
}
type ChildProps<P> = P extends unknown ? Omit<P, "children"> & { children?: ReactNode } : never;
export function widget<T extends ElementType>(type: T, props: ChildProps<ComponentPropsWithRef<T>> & AttributesWithData) {
  return { type, props };
}

// Rust invokes these bindings only under the corresponding presence guard.
// Check that invariant at the seam rather than asserting away nullable props.
export function required<T>(value: T | undefined | null): T {
  if (value == null) throw new Error("Missing data for mounted workbench element");
  return value;
}

type Bindings = Record<string, () => unknown>;
type Translate = (key: string) => string;
type Project = (bindings: Bindings, translate?: Translate) => ReactNode;
type Props = Attributes & { children?: ReactNode };
type BoundWidget = { type: ElementType; props: Props };

function keyed(type: ElementType, props: Props, create: typeof jsx) {
  const { key, ...attributes } = props;
  return create(type, attributes, key ?? undefined);
}

// Only mounted widgets ask for props. Leaf widgets (icons, buttons with
// their own content, panels) need no DOM prop merge or children traversal.
function leafWidget(field: string): Project {
  return bindings => {
    const { type, props } = bindings[field]() as BoundWidget;
    return "key" in props ? keyed(type, props, jsx) : jsx(type, props);
  };
}

function childList(children: Project[]): Project {
  const [a, b, c] = children;
  if (children.length === 1) return a;
  if (children.length === 2) return (bindings, t) => [a(bindings, t), b(bindings, t)];
  if (children.length === 3) return (bindings, t) => [a(bindings, t), b(bindings, t), c(bindings, t)];
  return (bindings, t) => {
    const nodes = new Array<ReactNode>(children.length);
    for (let i = 0; i < children.length; i++) nodes[i] = children[i](bindings, t);
    return nodes;
  };
}

const projections = new Map<string, Map<number, Project>>();
const decoder = new TextDecoder();

// The synchronous pass copies only static layout instructions, before calling
// a single binding. Nested views therefore cannot clobber a parent's frame.
// Cached projections never capture component instances, props or message text.
function readFrame(memory: WebAssembly.Memory, address: number): Project {
  const buffer = memory.buffer;
  const words = new Uint32Array(buffer, address, 4096);
  let index = 0;
  const string = () => {
    const offset = words[index++];
    const length = words[index++];
    return length ? decoder.decode(new Uint8Array(buffer, offset, length)) : "";
  };
  function node(): Project {
    const op = words[index++];
    if (op === 9) {
      const from = words[index++], to = words[index++];
      return bindings => (bindings.text() as string).slice(from, to);
    }
    if (op === 7) return () => null;
    if (op === 6) { const text = string(); return () => text; }
    if (op === 8) {
      const key = string();
      return (_, translate) => {
        if (!translate) throw new Error(`Missing translator for ${key}`);
        return translate(key);
      };
    }
    if (op === 5) {
      const field = string();
      return bindings => bindings[field]() as ReactNode;
    }
    if (op !== 1 && op !== 2) throw new Error(`Invalid workbench node ${op}`);
    const tag = op === 1 ? string() : "";
    const className = op === 1 ? string() : "";
    const field = string();
    // Specialize the Rust tree once per variant. No eval, generated source,
    // data-dependent element names or references to a particular pane.
    if (op === 2 && words[index] === 4) {
      index++;
      return leafWidget(field);
    }
    const constant: Record<string, string> = {};
    if (className) constant.className = className;
    const attrs = words[index] === 3;
    while (words[index] === 3) {
      index++;
      const key = string();
      constant[key] = string();
    }
    const children: Project[] = [];
    while (words[index] !== 4) children.push(node());
    index++;
    const create = children.length > 1 ? jsxs : jsx;
    const content = children.length ? childList(children) : undefined;
    if (op === 2) {
      return (bindings, t) => {
        const { type, props } = bindings[field]() as BoundWidget;
        if (content) props.children = content(bindings, t);
        return "key" in props ? keyed(type, props, create) : create(type, props);
      };
    }
    const element = tag === "fragment" ? Fragment : tag as keyof JSX.IntrinsicElements;
    if (!field) {
      if (!content) {
        const leaf = jsx(element, constant);
        return () => leaf;
      }
      if (attrs) return (bindings, t) => create(element, { ...constant, children: content(bindings, t) });
      if (className) return (bindings, t) => create(element, { className, children: content(bindings, t) });
      return (bindings, t) => create(element, { children: content(bindings, t) });
    }
    // The DOM adapter supplies a fresh props record. Complete it in place
    // before passing it to JSX, never mutating session or application data.
    return (bindings, t) => {
      const props = bindings[field]() as Props & { className?: string };
      if (attrs) Object.assign(props, constant);
      else if (className) props.className = className;
      if (content) props.children = content(bindings, t);
      return "key" in props ? keyed(element, props, create) : create(element, props);
    };
  }
  const root = node();
  if (words[index] !== 0) throw new Error("Invalid workbench frame");
  return root;
}

// Let React own the ref-bearing props. The static component boundary adds
// no DOM node and keeps the same cached Rust projection on every render.
export function Surface({ name, facts = [], bindings, translate }: {
  name: string;
  facts?: readonly unknown[];
  bindings: Bindings;
  translate?: Translate;
}): ReactNode {
  return surface(name, facts, bindings, translate);
}

export function surface(name: string, facts: readonly unknown[], bindings: Bindings, translate?: (key: string) => string): ReactNode {
  let variants = projections.get(name);
  if (!variants) projections.set(name, variants = new Map());
  if (facts.length > 32) throw new RangeError(`Too many inputs for ${name}`);
  let bits = 0;
  for (let i = 0; i < facts.length; ++i) if (facts[i]) bits |= 1 << i;
  let project = variants.get(bits);
  if (!project) {
    const vm = workbench();
    const draw = (vm as WebAssembly.Exports)[name];
    if (typeof draw !== "function") throw new Error(`Missing workbench view ${name}`);
    project = readFrame(vm.memory, draw(bits));
    if (variants.size === 16) variants.delete(variants.keys().next().value!);
    variants.set(bits, project);
  }
  return project(bindings, translate);
}

// Inline prose carries offsets into one specific message, not a reusable
// variant. Never put these frames (or the text) in the shared view cache.
export function inlineProse(text: string, className?: string): ReactNode {
  const vm = workbench();
  const buffer = vm.line_buffer(text.length);
  if (!buffer) return null;
  const units = new Uint16Array(vm.memory.buffer, buffer, text.length);
  for (let i = 0; i < text.length; i++) units[i] = text.charCodeAt(i);
  const frame = vm.prose(text.length);
  if (!frame) return null;
  return readFrame(vm.memory, frame)({
    root: () => dom<"div">({ className: className ? `markdown-body ${className}` : "markdown-body" }),
    text: () => text,
  });
}
