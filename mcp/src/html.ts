import { parse as parseDocument } from "parse5";

/**
 * A very small DOM over parse5, shaped like the slice of node-html-parser that
 * fetch-page needs: element nodes with tagName / childNodes / getAttribute /
 * text, text nodes, and selectors limited to a tag name or a single class,
 * optionally as a comma-separated list.
 *
 * The selector surface is deliberately tiny: every selector in this package is
 * a constant, so there is no user input to compile and no reason to carry a
 * full selector engine (and its dependency tree) for it.
 */

interface RawNode {
  nodeName: string;
  tagName?: string;
  value?: string;
  attrs?: Array<{ name: string; value: string }>;
  childNodes?: RawNode[];
}

export interface TextNode {
  nodeType: 3;
  text: string;
}

export interface OtherNode {
  nodeType: 8;
}

export interface ElementNode {
  nodeType: 1;
  tagName: string;
  childNodes: Node[];
  /** Concatenated text of every descendant text node, entities already decoded. */
  readonly text: string;
  getAttribute(name: string): string | undefined;
  querySelector(selector: string): ElementNode | null;
  querySelectorAll(selector: string): ElementNode[];
}

export type Node = ElementNode | TextNode | OtherNode;

export interface Document {
  childNodes: Node[];
  querySelector(selector: string): ElementNode | null;
  querySelectorAll(selector: string): ElementNode[];
}

function isElement(raw: RawNode): boolean {
  return typeof raw.tagName === "string" && raw.tagName.length > 0;
}

function textOf(nodes: Node[]): string {
  let out = "";
  for (const node of nodes) {
    if (node.nodeType === 3) out += node.text;
    else if (node.nodeType === 1) out += node.text;
  }
  return out;
}

const elements = new WeakMap<RawNode, ElementNode>();

function toElement(raw: RawNode): ElementNode {
  const cached = elements.get(raw);
  if (cached) return cached;
  const childNodes = (raw.childNodes ?? []).map(toNode);
  const attributes = new Map((raw.attrs ?? []).map((attribute) => [attribute.name, attribute.value]));
  const element: ElementNode = {
    nodeType: 1,
    tagName: raw.tagName!,
    childNodes,
    get text() {
      return textOf(childNodes);
    },
    getAttribute(name: string): string | undefined {
      return attributes.get(name);
    },
    querySelector(selector: string): ElementNode | null {
      return queryAll(raw, selector)[0] ?? null;
    },
    querySelectorAll(selector: string): ElementNode[] {
      return queryAll(raw, selector);
    },
  };
  elements.set(raw, element);
  return element;
}

function toNode(raw: RawNode): Node {
  if (isElement(raw)) return toElement(raw);
  if (raw.nodeName === "#text") return { nodeType: 3, text: raw.value ?? "" };
  return { nodeType: 8 };
}

function matches(raw: RawNode, selector: string): boolean {
  if (!isElement(raw)) return false;
  if (selector.startsWith(".")) {
    const classes = (raw.attrs?.find((attribute) => attribute.name === "class")?.value ?? "").split(/\s+/);
    return classes.includes(selector.slice(1));
  }
  return raw.tagName!.toLowerCase() === selector.toLowerCase();
}

function queryAll(root: RawNode, selector: string): ElementNode[] {
  const parts = selector.split(",").map((part) => part.trim()).filter(Boolean);
  const found: ElementNode[] = [];
  const walk = (node: RawNode): void => {
    for (const child of node.childNodes ?? []) {
      if (isElement(child) && parts.some((part) => matches(child, part))) found.push(toElement(child));
      walk(child);
    }
  };
  walk(root);
  return found;
}

/** Parse a full HTML document. `<script>`, `<style>` and `<noscript>` bodies stay raw text. */
export function parse(html: string): Document {
  const document = parseDocument(html) as unknown as RawNode;
  return {
    childNodes: (document.childNodes ?? []).map(toNode),
    querySelector: (selector) => queryAll(document, selector)[0] ?? null,
    querySelectorAll: (selector) => queryAll(document, selector),
  };
}
