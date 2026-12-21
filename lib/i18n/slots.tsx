import { Fragment, type ReactNode } from "react";

/**
 * Renders a translated template whose `{name}` slots are elements (code, strong), not plain values.
 * Slots without a node stay as literal text, matching `interpolateMessage`.
 */
export function renderMessageSlots(template: string, nodes: Readonly<Record<string, ReactNode>>): ReactNode[] {
  return template.split(/\{([\w.-]+)\}/).map((part, index) => {
    if (index % 2 === 0) return part;
    return <Fragment key={index}>{part in nodes ? nodes[part] : `{${part}}`}</Fragment>;
  });
}
