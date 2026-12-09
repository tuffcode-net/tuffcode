import type {
  BrowserActOutcome,
  BrowserActRequest,
  BrowserSnapshotNode,
  BrowserState,
  BrowserWaitOutcome,
  BrowserWaitRequest,
} from './bridge';

/**
 * Chrome DevTools Protocol automation for the browser dock.
 *
 * The page is a normal Chromium renderer inside a `WebContentsView`, so the protocol
 * Playwright and Puppeteer speak is available through `webContents.debugger.sendCommand`
 * without exposing Node to the page. Every call sits behind the narrow `Cdp` interface,
 * so the snapshot builder, the input layer and the wait loop are unit tested against a
 * fake and Electron main only has to supply `sendCommand`.
 */

/** The subset of `webContents.debugger` this module uses. */
export interface Cdp {
  sendCommand(method: string, params?: Record<string, unknown>): Promise<unknown>;
}

/** Bounds keep a pathological page from turning a snapshot into a megabyte of text. */
export const SNAPSHOT_NODE_LIMIT = 120;
export const SNAPSHOT_NAME_LIMIT = 120;
/** Live field values cross to the server, so they are bounded here as strictly as names. */
export const SNAPSHOT_VALUE_LIMIT = 120;
const FLATTENED_NODE_LIMIT = 4_000;

/** Roles that describe structure rather than something a model can act on. */
const SKIPPED_ROLES: Record<string, true> = {
  none: true,
  generic: true,
  presentation: true,
  InlineTextBox: true,
  StaticText: true,
  LineBreak: true,
  RootWebArea: true,
  WebArea: true,
  paragraph: true,
  blockquote: true,
  list: true,
  group: true,
  Section: true,
  LabelText: true,
  Legend: true,
};

/** Roles worth keeping even when they carry no accessible name. */
const NAMELESS_ROLES: Record<string, true> = {
  textbox: true,
  searchbox: true,
  combobox: true,
  checkbox: true,
  radio: true,
  switch: true,
  slider: true,
  spinbutton: true,
  tab: true,
  listbox: true,
  option: true,
  menuitem: true,
  menuitemcheckbox: true,
  menuitemradio: true,
  progressbar: true,
  alert: true,
  alertdialog: true,
  dialog: true,
};

/** Roles whose AX `value` is the live field content the model needs to read. */
const VALUE_ROLES: Record<string, true> = {
  textbox: true,
  searchbox: true,
  combobox: true,
  spinbutton: true,
  slider: true,
};

/** State keywords the harness needs; anything else is dropped before it reaches the wire. */
const KEPT_STATES = [
  'disabled',
  'checked',
  'selected',
  'expanded',
  'pressed',
  'required',
  'readonly',
  'invalid',
  'focused',
  'busy',
  'modal',
] as const;

export type BrowserNodeState = (typeof KEPT_STATES)[number];

export interface AxProperty {
  name?: string;
  value?: unknown;
}

export interface AxNode {
  nodeId?: string;
  backendDOMNodeId?: number;
  frameId?: string;
  ignored?: boolean;
  role?: { value?: string };
  name?: { value?: string };
  value?: { value?: unknown };
  description?: { value?: string };
  properties?: AxProperty[];
}

export interface SnapshotOptions {
  /** Nodes to keep; the caller may ask for fewer than the protocol maximum. */
  limit?: number;
}

export interface SnapshotResult {
  nodes: BrowserSnapshotNode[];
  truncated: boolean;
  /**
   * True when the DOM tree could not be read, so no node carries the submit, password
   * or form flag. The classifier treats every ref in an unclassified snapshot as risky:
   * an unreadable tree must never grade a submit button safe.
   */
  unclassified: boolean;
  /** Backend node ids in ref order, so an action resolves the exact node again. */
  backendIds: number[];
  /** The main frame's id, so a ref inside a child frame can be refused. */
  mainFrameId?: string;
}

interface DomFlags {
  submit: boolean;
  password: boolean;
  form: boolean;
}

interface FlattenedNode {
  backendNodeId?: number;
  nodeId?: number;
  nodeName?: string;
  attributes?: string[];
  parentId?: number;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

/** Roles and names are the model's whole view of the page, so both are bounded here. */
function cleanName(value: unknown): string {
  return text(value).slice(0, SNAPSHOT_NAME_LIMIT);
}

function propertyValue(node: AxNode, name: string): unknown {
  const entry = (node.properties ?? []).find((candidate) => candidate.name === name);
  if (entry === undefined) return undefined;
  const value: unknown = entry.value;
  if (typeof value !== 'object' || value === null || !('value' in value)) return value;
  return value.value;
}

/** CDP answers are `unknown`; each domain read narrows the field it needs. */
function readNodes<T>(value: unknown): T[] {
  if (typeof value !== 'object' || value === null || !('nodes' in value)) return [];
  const nodes: unknown = value.nodes;
  return Array.isArray(nodes) ? (nodes as T[]) : [];
}

function readQuad(value: unknown): number[] | null {
  if (typeof value !== 'object' || value === null || !('model' in value)) return null;
  const model: unknown = value.model;
  if (typeof model !== 'object' || model === null || !('content' in model)) return null;
  const content: unknown = model.content;
  if (!Array.isArray(content)) return null;
  return content.every((entry) => typeof entry === 'number') ? content : null;
}

function readResultValue(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || !('result' in value)) return undefined;
  const result: unknown = value.result;
  if (typeof result !== 'object' || result === null || !('value' in result)) return undefined;
  return result.value;
}

/** Attributes arrive as a flat `[name, value, name, value]` array from CDP. */
function attributeMap(node: FlattenedNode): Map<string, string> {
  const map = new Map<string, string>();
  const attributes = node.attributes ?? [];
  for (let index = 0; index + 1 < attributes.length; index += 2) {
    const key = attributes[index];
    const value = attributes[index + 1];
    if (key !== undefined && value !== undefined) map.set(key.toLowerCase(), value);
  }
  return map;
}

/**
 * One `DOM.getFlattenedDocument` call describes the whole tree, including open shadow
 * roots, so the risky-element flags cost one round trip instead of one per node. A form
 * member is any node whose ancestor chain reaches a `FORM`, which is what the approval
 * classifier needs to know.
 */
function domFlags(flattened: readonly FlattenedNode[]): Map<number, DomFlags> {
  const byId = new Map<number, FlattenedNode>();
  for (const node of flattened) {
    if (typeof node.nodeId === 'number') byId.set(node.nodeId, node);
  }
  const insideForm = new Map<number, boolean>();
  const inForm = (node: FlattenedNode): boolean => {
    if (typeof node.nodeId === 'number') {
      const cached = insideForm.get(node.nodeId);
      if (cached !== undefined) return cached;
    }
    const name = (node.nodeName ?? '').toUpperCase();
    if (name === 'FORM') return true;
    const parentId = node.parentId;
    if (typeof parentId !== 'number') return false;
    const parent = byId.get(parentId);
    if (parent === undefined) return false;
    const result = inForm(parent);
    if (typeof node.nodeId === 'number') insideForm.set(node.nodeId, result);
    return result;
  };
  const flags = new Map<number, DomFlags>();
  for (const node of flattened) {
    if (typeof node.backendNodeId !== 'number') continue;
    const name = (node.nodeName ?? '').toUpperCase();
    if (name === 'FORM') continue;
    const attributes = attributeMap(node);
    const type = (attributes.get('type') ?? '').toLowerCase();
    const form = inForm(node);
    // A button with no type attribute defaults to submit only inside a form; outside one
    // it is a plain button, so grading it submit would ask for approval on a safe click.
    const submit =
      (name === 'BUTTON' && (type === 'submit' || (type === '' && form))) ||
      (name === 'INPUT' && (type === 'submit' || type === 'image'));
    const password = name === 'INPUT' && type === 'password';
    if (!submit && !password && !form) continue;
    flags.set(node.backendNodeId, { submit, password, form });
  }
  return flags;
}

/**
 * A fresh, consistent view of the page's semantic controls in document order. The
 * accessibility tree supplies role, name, state and the live value; one DOM walk
 * supplies the submit, password and form flags the approval classifier reads.
 * The protocol tree covers the main frame, so controls inside an iframe are not
 * listed here at all; the frame guards in resolution remain for any node that
 * ever arrives carrying a frame id.
 */
export async function snapshotAccessibility(
  cdp: Cdp,
  options: SnapshotOptions = {},
): Promise<SnapshotResult> {
  const limit = options.limit ?? SNAPSHOT_NODE_LIMIT;
  await cdp.sendCommand('Accessibility.enable');
  let flattened: FlattenedNode[] = [];
  let unclassified = false;
  try {
    // `DOM.enable` is mandatory before `getFlattenedDocument`, which otherwise rejects
    // with "DOM agent hasn't been enabled".
    await cdp.sendCommand('DOM.enable');
    const all = readNodes<FlattenedNode>(
      await cdp.sendCommand('DOM.getFlattenedDocument', { depth: -1, pierce: true }),
    );
    // Truncating the DOM walk drops risk flags for controls past the limit, which would
    // grade them safe by omission. A truncated walk is unclassified, exactly like a
    // failed one: the registry then marks every ref risky.
    if (all.length > FLATTENED_NODE_LIMIT) unclassified = true;
    flattened = all.slice(0, FLATTENED_NODE_LIMIT);
  } catch {
    // The DOM domain can refuse a document that is being replaced. The AX tree alone
    // still describes the page, but without the risky-element flags, so the whole
    // snapshot fails closed instead of grading every control safe.
    flattened = [];
    unclassified = true;
  }
  const flags = domFlags(flattened);
  const raw = readNodes<AxNode>(await cdp.sendCommand('Accessibility.getFullAXTree'));
  const mainFrameId = await mainFrameIdOf(cdp);
  const nodes: BrowserSnapshotNode[] = [];
  const backendIds: number[] = [];
  let truncated = false;
  for (const node of raw) {
    if (nodes.length >= limit) {
      truncated = true;
      break;
    }
    if (node.ignored === true) continue;
    const role = text(node.role?.value);
    if (role.length === 0 || SKIPPED_ROLES[role] === true) continue;
    const name = cleanName(node.name?.value);
    if (name.length === 0 && NAMELESS_ROLES[role] !== true) continue;
    const nodeFlags =
      typeof node.backendDOMNodeId === 'number' ? flags.get(node.backendDOMNodeId) : undefined;
    const password = nodeFlags?.password === true || propertyValue(node, 'protected') === true;
    const state: Partial<Record<BrowserNodeState, boolean>> = {};
    for (const key of KEPT_STATES) {
      const value = propertyValue(node, key);
      if (typeof value === 'boolean') state[key] = value;
      else if (key === 'invalid' && typeof value === 'string' && value !== 'false') {
        state.invalid = true;
      }
    }
    // Values are dropped entirely when the DOM read failed: with no DOM flags the
    // password detection rests on the AX protected property alone, and a value must
    // never ride on that single signal. Password values are always redacted.
    const rawValue =
      VALUE_ROLES[role] === true && !password && !unclassified
        ? text(node.value?.value).slice(0, SNAPSHOT_VALUE_LIMIT)
        : '';
    nodes.push({
      role,
      name,
      ...(typeof node.backendDOMNodeId === 'number' ? { backendId: node.backendDOMNodeId } : {}),
      ...(typeof node.frameId === 'string' ? { frameId: node.frameId } : {}),
      ...(nodeFlags?.submit === true ? { submit: true } : {}),
      ...(password ? { password: true } : {}),
      ...(nodeFlags?.form === true ? { form: true } : {}),
      ...(rawValue.length > 0 ? { value: rawValue } : {}),
      ...(Object.keys(state).length > 0 ? { state } : {}),
    });
    backendIds.push(typeof node.backendDOMNodeId === 'number' ? node.backendDOMNodeId : 0);
  }
  return {
    nodes,
    truncated,
    unclassified,
    backendIds,
    ...(mainFrameId === undefined ? {} : { mainFrameId }),
  };
}

/**
 * The page's own frame id. A node whose `frameId` is anything else lives in a child frame,
 * where `DOM.getBoxModel` answers coordinates that a top-level mouse event cannot use.
 */
async function mainFrameIdOf(cdp: Cdp): Promise<string | undefined> {
  try {
    const tree = await cdp.sendCommand('Page.getFrameTree');
    if (typeof tree !== 'object' || tree === null || !('frameTree' in tree)) return undefined;
    const frameTree: unknown = tree.frameTree;
    if (typeof frameTree !== 'object' || frameTree === null || !('frame' in frameTree)) {
      return undefined;
    }
    const frame: unknown = frameTree.frame;
    if (typeof frame !== 'object' || frame === null || !('id' in frame)) return undefined;
    return typeof frame.id === 'string' ? frame.id : undefined;
  } catch {
    return undefined;
  }
}

/** The node a `@eN` ref names, re-resolved against the page as it is now. */
export async function resolveRef(
  cdp: Cdp,
  request: Pick<
    BrowserActRequest,
    | 'ref'
    | 'role'
    | 'name'
    | 'frameId'
    | 'action'
    | 'backendId'
    | 'expectedSubmit'
    | 'expectedPassword'
    | 'expectedForm'
    | 'expectedUnclassified'
  >,
): Promise<{ node: BrowserSnapshotNode; backendId: number } | { error: string }> {
  const snapshot = await snapshotAccessibility(cdp);
  const index = request.ref - 1;
  const node = snapshot.nodes[index];
  if (node === undefined) {
    return { error: `ref @e${request.ref} is not on the page; take a new snapshot` };
  }
  if (node.role !== request.role || node.name !== request.name) {
    return { error: `ref @e${request.ref} is stale; take a new snapshot` };
  }
  if (
    request.frameId !== undefined &&
    node.frameId !== undefined &&
    node.frameId !== request.frameId
  ) {
    return { error: `ref @e${request.ref} belongs to another frame; take a new snapshot` };
  }
  // A node inside a child frame reports that frame's own viewport coordinates, and a
  // top-level `Input.dispatchMouseEvent` would land somewhere else on the page. Acting
  // across frame boundaries is not implemented, so it fails closed instead of clicking
  // the wrong element.
  if (node.frameId !== undefined && node.frameId !== snapshot.mainFrameId) {
    return {
      error: `ref @e${request.ref} is inside an iframe; acting inside a frame is not supported yet`,
    };
  }
  const backendId = snapshot.backendIds[index] ?? 0;
  if (backendId === 0) {
    return { error: `ref @e${request.ref} has no node the browser can act on` };
  }
  // Exact identity: when the server supplied the backend id from the snapshot
  // registry, the live node at this index must be that same node. Role and name
  // alone cannot tell two identical controls apart, so a different backend id
  // (a duplicate inserted, or the slot reused) is stale even if the label matches.
  if (
    request.backendId !== undefined &&
    request.backendId !== 0 &&
    node.backendId !== request.backendId
  ) {
    return { error: `ref @e${request.ref} is stale; take a new snapshot` };
  }
  // Risk drift: the classifier graded the snapshot-time flags. If the live node's
  // submit, password or form membership changed since (a page mutating after the
  // snapshot), the approval the user gave no longer describes this action, so the
  // ref is refused instead of riding the old grading. A change in classified
  // state in either direction also refuses: grading must be re-done from a fresh
  // snapshot rather than inferred across the boundary.
  const graded =
    request.expectedSubmit !== undefined ||
    request.expectedPassword !== undefined ||
    request.expectedForm !== undefined ||
    request.expectedUnclassified !== undefined;
  if (graded) {
    const expectedUnclassified = request.expectedUnclassified === true;
    if (snapshot.unclassified !== expectedUnclassified) {
      return {
        error: `ref @e${request.ref} risk flags changed; take a new snapshot`,
      };
    }
    if (!expectedUnclassified) {
      const drifted =
        (node.submit === true) !== (request.expectedSubmit === true) ||
        (node.password === true) !== (request.expectedPassword === true) ||
        (node.form === true) !== (request.expectedForm === true);
      if (drifted) {
        return {
          error: `ref @e${request.ref} risk flags changed; take a new snapshot`,
        };
      }
    }
  }
  // Scrolling to a disabled control is harmless; every other action would be swallowed
  // by it, so it is refused before any input is dispatched.
  if (node.state?.['disabled'] === true && request.action !== 'scroll') {
    return { error: `ref @e${request.ref} is disabled and ignores input` };
  }
  return { node, backendId };
}

/** The centre of a node in viewport coordinates, scrolled into view when needed. */
async function centerOf(cdp: Cdp, backendId: number): Promise<{ x: number; y: number } | null> {
  try {
    await cdp.sendCommand('DOM.scrollIntoViewIfNeeded', { backendNodeId: backendId });
  } catch {
    // A node inside a hidden container cannot be scrolled to; the box read decides.
  }
  const quad = readQuad(await cdp.sendCommand('DOM.getBoxModel', { backendNodeId: backendId }));
  if (quad === null || quad.length < 8) return null;
  const x = (quad[0]! + quad[2]! + quad[4]! + quad[6]!) / 4;
  const y = (quad[1]! + quad[3]! + quad[5]! + quad[7]!) / 4;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y };
}

/**
 * True when the protocol names a frame owner for the node. `DOM.getFrameOwner` answers
 * for nodes inside a child frame and errors for top-level nodes, so it does not depend
 * on the AX tree carrying a frame id for the node at all.
 */
async function isInFrame(cdp: Cdp, backendId: number): Promise<boolean> {
  try {
    const owner = await cdp.sendCommand('DOM.getFrameOwner', { backendNodeId: backendId });
    if (typeof owner !== 'object' || owner === null || !('frameOwner' in owner)) return false;
    const frameOwner: unknown = owner.frameOwner;
    return (
      typeof frameOwner === 'object' &&
      frameOwner !== null &&
      'backendNodeId' in frameOwner &&
      typeof frameOwner.backendNodeId === 'number' &&
      frameOwner.backendNodeId > 0
    );
  } catch {
    return false;
  }
}

/** The runtime object id for a backend node, for the hit-target check below. */
async function resolveObjectId(cdp: Cdp, backendId: number): Promise<string | null> {
  const resolved: unknown = await cdp.sendCommand('DOM.resolveNode', { backendNodeId: backendId });
  if (typeof resolved !== 'object' || resolved === null || !('object' in resolved)) return null;
  const object: unknown = resolved.object;
  if (typeof object !== 'object' || object === null || !('objectId' in object)) return null;
  return typeof object.objectId === 'string' ? object.objectId : null;
}

/**
 * True when another element covers the node's centre. The check is the target itself or
 * a descendant of it (a label span inside a button is the normal hit), so an unrelated
 * overlay at the centre refuses the click instead of receiving it. An unreadable probe
 * reports not blocked: the snapshot and box reads already pinned the node, and a probe
 * failure must not make every action on a real page fail.
 */
async function hitBlocked(
  cdp: Cdp,
  backendId: number,
  point: { x: number; y: number },
): Promise<boolean> {
  try {
    const objectId = await resolveObjectId(cdp, backendId);
    if (objectId === null) return false;
    const hit = readResultValue(
      await cdp.sendCommand('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration:
          'function (x, y) { const el = document.elementFromPoint(x, y);' +
          ' return el === this || (el !== null && this.contains(el)); }',
        arguments: [{ value: Math.round(point.x) }, { value: Math.round(point.y) }],
        returnByValue: true,
      }),
    );
    return hit === false;
  } catch {
    return false;
  }
}

/** Whether a viewport point is inside the layout viewport, when that size is readable. */
async function pointOutsideViewport(cdp: Cdp, point: { x: number; y: number }): Promise<boolean> {
  const size = await viewport(cdp).catch(() => null);
  if (size === null || size.width <= 0 || size.height <= 0) return false;
  return point.x < 0 || point.y < 0 || point.x > size.width || point.y > size.height;
}

/** Keys the browser understands as real input, with the virtual key code it expects. */
const KEY_CODES: Record<string, { code: string; keyCode: number; text?: string }> = {
  Enter: { code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { code: 'Tab', keyCode: 9 },
  Escape: { code: 'Escape', keyCode: 27 },
  Backspace: { code: 'Backspace', keyCode: 8 },
  Delete: { code: 'Delete', keyCode: 46 },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  Home: { code: 'Home', keyCode: 36 },
  End: { code: 'End', keyCode: 35 },
  PageUp: { code: 'PageUp', keyCode: 33 },
  PageDown: { code: 'PageDown', keyCode: 34 },
  Space: { code: 'Space', keyCode: 32, text: ' ' },
};

/** Modifier bits as the protocol defines them. */
const MODIFIERS: Record<string, number> = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };

interface ParsedKey {
  key: string;
  modifiers: number;
  /** Modifier tokens the browser does not know; the press is refused rather than degraded. */
  unknownModifiers: string[];
}

function parseKey(raw: string): ParsedKey {
  const parts = raw
    .split('+')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const key = parts.pop() ?? 'Enter';
  let modifiers = 0;
  const unknownModifiers: string[] = [];
  for (const part of parts) {
    const normalized = part.charAt(0).toUpperCase() + part.slice(1).toLowerCase();
    const bit = MODIFIERS[normalized];
    if (bit === undefined) unknownModifiers.push(part);
    else modifiers |= bit;
  }
  return { key, modifiers, unknownModifiers };
}

/**
 * The protocol mapping for one key. Named keys come from the table; a single printable
 * character (the `a` in `Control+a`) maps to its virtual key code, with a char event
 * only when no editing modifier is held, so Control+a selects instead of typing.
 */
function keyMapping(
  key: string,
  modifiers: number,
): { code: string; keyCode: number; text?: string } | undefined {
  const named = KEY_CODES[key];
  if (named !== undefined) return named;
  if (!/^[a-zA-Z0-9]$/.test(key)) return undefined;
  const upper = key.toUpperCase();
  const editingModifier =
    (modifiers & (MODIFIERS['Control']! | MODIFIERS['Meta']! | MODIFIERS['Alt']!)) !== 0;
  return {
    code: /[0-9]/.test(key) ? `Digit${key}` : `Key${upper}`,
    keyCode: upper.charCodeAt(0),
    ...(editingModifier ? {} : { text: key }),
  };
}

/**
 * A click at one point. A double click is two press/release pairs with an incrementing
 * `clickCount`, which is what Chromium uses to synthesise `dblclick`; a single pair with
 * `clickCount: 2` never fires it.
 */
async function clickAt(
  cdp: Cdp,
  point: { x: number; y: number },
  button: 'left' | 'right',
  clicks = 1,
): Promise<void> {
  await cdp.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
  for (let clickCount = 1; clickCount <= clicks; clickCount += 1) {
    const common = { x: point.x, y: point.y, button, clickCount };
    await cdp.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', ...common });
    await cdp.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', ...common });
  }
}

/**
 * Real browser input. Every action re-resolves the ref, refuses a stale or disabled
 * target, and then drives Chromium's own input pipeline: a click is a mouse event at the
 * node's centre, typing is `Input.insertText` into the focused field, and a key is a
 * keydown, char and keyup sequence. Only `<select>` uses the browser's own value setter,
 * because a native dropdown is not a coordinate target a model can see.
 */
export async function performAction(
  cdp: Cdp,
  request: BrowserActRequest,
): Promise<BrowserActOutcome> {
  const resolved = await resolveRef(cdp, request);
  if ('error' in resolved) return { ok: false, reason: resolved.error };
  const { node, backendId } = resolved;
  const outcome: BrowserActOutcome = {
    ok: true,
    role: node.role,
    name: node.name,
    ...(node.frameId === undefined ? {} : { frameId: node.frameId }),
  };
  try {
    // Frame ownership is checked against the live node, not only the AX frame id:
    // a node inside a child frame reports frame-local box coordinates, and a
    // top-level mouse event at those coordinates would land on the wrong element.
    if (await isInFrame(cdp, backendId)) {
      return {
        ok: false,
        reason: `ref @e${request.ref} is inside an iframe; acting inside a frame is not supported yet`,
      };
    }
    // Coordinate actions must land on the resolved node itself: the point has to be
    // inside the viewport and the topmost element there has to be the target (or a
    // descendant of it), never whatever happens to cover its centre.
    const pointForTarget = async (): Promise<
      { point: { x: number; y: number } } | { error: string }
    > => {
      const point = await centerOf(cdp, backendId);
      if (point === null) return { error: 'the target has no box on screen' };
      if (await pointOutsideViewport(cdp, point)) {
        return { error: 'the target is outside the viewport' };
      }
      if (await hitBlocked(cdp, backendId, point)) {
        return { error: `another element covers ref @e${request.ref} at its centre` };
      }
      return { point };
    };
    switch (request.action) {
      case 'scroll': {
        await cdp.sendCommand('DOM.scrollIntoViewIfNeeded', { backendNodeId: backendId });
        return outcome;
      }
      case 'hover': {
        const target = await pointForTarget();
        if ('error' in target) return { ok: false, reason: target.error };
        await cdp.sendCommand('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: target.point.x,
          y: target.point.y,
        });
        return outcome;
      }
      case 'click':
      case 'doubleClick':
      case 'rightClick': {
        const target = await pointForTarget();
        if ('error' in target) return { ok: false, reason: target.error };
        if (request.action === 'doubleClick') await clickAt(cdp, target.point, 'left', 2);
        else await clickAt(cdp, target.point, request.action === 'rightClick' ? 'right' : 'left');
        return outcome;
      }
      case 'type': {
        // Typing into a non-field would report success while insertText goes nowhere
        // (or selects page text), so the target has to be a text-entry role first.
        if (node.role !== 'textbox' && node.role !== 'searchbox' && node.role !== 'spinbutton') {
          return { ok: false, reason: `ref @e${request.ref} (${node.role}) cannot be typed into` };
        }
        await cdp.sendCommand('DOM.focus', { backendNodeId: backendId });
        if (request.replace !== false) {
          // Select the field's content so typing replaces it, through the browser's own
          // selection model rather than a synthetic value assignment.
          const modifier =
            process.platform === 'darwin' ? MODIFIERS['Meta']! : MODIFIERS['Control']!;
          await cdp.sendCommand('Input.dispatchKeyEvent', {
            type: 'rawKeyDown',
            key: 'a',
            code: 'KeyA',
            windowsVirtualKeyCode: 65,
            nativeVirtualKeyCode: 65,
            modifiers: modifier,
          });
          await cdp.sendCommand('Input.dispatchKeyEvent', {
            type: 'keyUp',
            key: 'a',
            code: 'KeyA',
            windowsVirtualKeyCode: 65,
            nativeVirtualKeyCode: 65,
            modifiers: modifier,
          });
        }
        await cdp.sendCommand('Input.insertText', { text: request.text ?? '' });
        return outcome;
      }
      case 'press': {
        // Validate the key before focusing anything, so a refused press has no
        // side effect on the page at all.
        const { key, modifiers, unknownModifiers } = parseKey(request.key ?? 'Enter');
        if (unknownModifiers.length > 0) {
          return { ok: false, reason: `unsupported modifier: ${unknownModifiers.join(', ')}` };
        }
        const mapping = keyMapping(key, modifiers);
        if (mapping === undefined) return { ok: false, reason: `unsupported key: ${key}` };
        await cdp.sendCommand('DOM.focus', { backendNodeId: backendId });
        const base = {
          key,
          code: mapping.code,
          windowsVirtualKeyCode: mapping.keyCode,
          nativeVirtualKeyCode: mapping.keyCode,
          modifiers,
        };
        await cdp.sendCommand('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
        if (mapping.text !== undefined) {
          await cdp.sendCommand('Input.dispatchKeyEvent', {
            type: 'char',
            ...base,
            text: mapping.text,
          });
        }
        await cdp.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
        return outcome;
      }
      case 'select': {
        const value = request.text ?? '';
        const objectId = await resolveObjectId(cdp, backendId);
        if (objectId === null) return { ok: false, reason: 'the target cannot be resolved' };
        const applied = readResultValue(
          await cdp.sendCommand('Runtime.callFunctionOn', {
            objectId,
            functionDeclaration:
              'function (value) { const el = this; if (!el || el.tagName !== "SELECT") return false;' +
              ' const options = Array.from(el.options || []);' +
              ' const match = options.find((option) => option.value === value)' +
              ' || options.find((option) => option.text.trim() === value);' +
              ' if (!match) return false;' +
              ' el.value = match.value;' +
              ' el.dispatchEvent(new Event("input", { bubbles: true }));' +
              ' el.dispatchEvent(new Event("change", { bubbles: true }));' +
              ' return true; }',
            arguments: [{ value }],
            returnByValue: true,
          }),
        );
        if (applied !== true) return { ok: false, reason: `no option matches "${value}"` };
        return outcome;
      }
      default:
        return { ok: false, reason: `unsupported action: ${String(request.action)}` };
    }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

async function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  await promise;
}

/**
 * Bounded waiting. The protocol has no "wait for the page to be ready" verb, so this
 * polls the state the caller named and returns as soon as it holds, with the observed
 * value either way. It never runs past the timeout it was given.
 */
export async function waitFor(
  cdp: Cdp,
  request: BrowserWaitRequest,
  state: () => BrowserState,
): Promise<BrowserWaitOutcome> {
  // The bridge rejects a call after its own 15s timeout, so a longer wait here could only
  // fail with a timeout the model never asked for. Stay below that shared deadline.
  const timeoutMs = Math.min(Math.max(request.timeoutMs ?? 8_000, 100), 10_000);
  const deadline = Date.now() + timeoutMs;
  const value = request.value ?? '';
  // An empty match value would succeed vacuously on the first poll (every string
  // includes the empty string), reporting a wait that never waited.
  if (
    (request.for === 'url' || request.for === 'title' || request.for === 'text') &&
    value.trim().length === 0
  ) {
    return {
      ok: false,
      state: state(),
      reason: `value is required when waiting for ${request.for}`,
    };
  }
  for (;;) {
    const current = state();
    let matched = false;
    switch (request.for) {
      case 'url': {
        try {
          matched = new RegExp(value).test(current.url);
        } catch {
          matched = current.url.includes(value);
        }
        break;
      }
      case 'title':
        matched = current.title.includes(value);
        break;
      case 'text': {
        const wanted = value.trim();
        // A navigation destroys the execution context mid-poll, so an evaluate failure is
        // "not yet", not a failed wait: the next poll runs against the new document.
        try {
          matched =
            readResultValue(
              await cdp.sendCommand('Runtime.evaluate', {
                expression:
                  '(() => { const text = document.body ? document.body.innerText : "";' +
                  ` return text.includes(${JSON.stringify(wanted)}); })()`,
                returnByValue: true,
              }),
            ) === true;
        } catch {
          matched = false;
        }
        break;
      }
      default:
        // `load` and `idle` heard the same way: a page that is not loading has
        // reached whatever state it will reach.
        matched = !current.loading;
        break;
    }
    // Re-read state on the way out: a text poll awaits the protocol, and the page
    // may have moved, so the first snapshot of this iteration can be stale.
    if (matched) return { ok: true, state: state() };
    if (Date.now() >= deadline) {
      return {
        ok: false,
        state: state(),
        reason: `timed out after ${timeoutMs}ms waiting for ${request.for}`,
      };
    }
    await sleep(120);
  }
}

/** The page's own viewport, so a screenshot can be described honestly. */
export async function viewport(cdp: Cdp): Promise<{ width: number; height: number } | null> {
  const layout = await cdp.sendCommand('Page.getLayoutMetrics');
  if (typeof layout !== 'object' || layout === null || !('cssLayoutViewport' in layout))
    return null;
  const box: unknown = layout.cssLayoutViewport;
  if (typeof box !== 'object' || box === null) return null;
  const width: unknown = 'clientWidth' in box ? box.clientWidth : undefined;
  const height: unknown = 'clientHeight' in box ? box.clientHeight : undefined;
  if (typeof width !== 'number' || typeof height !== 'number') return null;
  return { width, height };
}
