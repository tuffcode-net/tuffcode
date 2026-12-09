import { describe, expect, it } from 'vitest';
import { performAction, snapshotAccessibility, waitFor, type Cdp } from './browser-cdp';

/** A protocol fake that answers each domain read from the given tables. */
function fakeCdp(options: {
  ax?: unknown[];
  flattened?: unknown;
  flatError?: string;
  calls?: string[];
}): Cdp {
  return {
    sendCommand: async (method) => {
      options.calls?.push(method);
      if (method === 'DOM.getFlattenedDocument') {
        if (options.flatError !== undefined) throw new Error(options.flatError);
        return { nodes: options.flattened ?? [] };
      }
      if (method === 'Accessibility.getFullAXTree') return { nodes: options.ax ?? [] };
      return {};
    },
  };
}

const button = {
  role: { value: 'button' },
  name: { value: 'Send' },
  backendDOMNodeId: 9,
};

describe('snapshotAccessibility', () => {
  it('enables the DOM domain before reading the flattened document', async () => {
    const calls: string[] = [];
    await snapshotAccessibility(fakeCdp({ ax: [button], flatError: 'nope', calls }));
    // Reading the DOM without enabling it rejects with "DOM agent hasn't been enabled",
    // so the enable must precede the read on every snapshot.
    expect(calls).toEqual([
      'Accessibility.enable',
      'DOM.enable',
      'DOM.getFlattenedDocument',
      'Accessibility.getFullAXTree',
      // The frame tree is read last, so a ref inside a child frame can be refused.
      'Page.getFrameTree',
    ]);
  });

  it('marks a snapshot unclassified when the DOM tree cannot be read', async () => {
    const result = await snapshotAccessibility(
      fakeCdp({ ax: [button], flatError: 'DOM agent has not been enabled' }),
    );
    // The fail-closed half: a lost DOM read must never grade a submit button safe.
    expect(result.unclassified).toBe(true);
    expect(result.nodes[0]).toEqual({ role: 'button', name: 'Send', backendId: 9 });
    expect(result.nodes[0]?.submit).toBeUndefined();
  });

  it('flags a submit button and a password field from the DOM tree', async () => {
    const result = await snapshotAccessibility(
      fakeCdp({
        ax: [
          button,
          {
            role: { value: 'textbox' },
            name: { value: 'Password' },
            backendDOMNodeId: 10,
            value: { value: 'secret' },
          },
        ],
        flattened: [
          { nodeId: 1, nodeName: 'FORM', backendNodeId: 1 },
          {
            nodeId: 2,
            nodeName: 'BUTTON',
            parentId: 1,
            backendNodeId: 9,
            attributes: ['type', 'submit'],
          },
          {
            nodeId: 3,
            nodeName: 'INPUT',
            parentId: 1,
            backendNodeId: 10,
            attributes: ['type', 'password'],
          },
        ],
      }),
    );
    expect(result.unclassified).toBe(false);
    expect(result.nodes[0]).toMatchObject({ submit: true, form: true });
    expect(result.nodes[1]).toMatchObject({ password: true, form: true });
    // A password value never reaches the model.
    expect(result.nodes[1]?.value).toBeUndefined();
  });

  it('drops structural nodes so an unnamed form cannot shift every ref', async () => {
    const result = await snapshotAccessibility(
      fakeCdp({
        ax: [
          { role: { value: 'RootWebArea' }, name: { value: 'Form' } },
          { role: { value: 'form' }, name: { value: '' } },
          { role: { value: 'link' }, name: { value: 'More' }, backendDOMNodeId: 4 },
        ],
        flattened: [],
      }),
    );
    expect(result.nodes.map((node) => `${node.role}:${node.name}`)).toEqual(['link:More']);
  });

  it('keeps the live value of a text field and the checked state of a control', async () => {
    const result = await snapshotAccessibility(
      fakeCdp({
        ax: [
          {
            role: { value: 'checkbox' },
            name: { value: 'Remember me' },
            backendDOMNodeId: 11,
            properties: [{ name: 'checked', value: { value: true } }],
          },
          {
            role: { value: 'textbox' },
            name: { value: 'Email' },
            backendDOMNodeId: 12,
            value: { value: 'a@b.test' },
          },
        ],
        flattened: [],
      }),
    );
    expect(result.nodes[0]?.state).toEqual({ checked: true });
    expect(result.nodes[1]?.value).toBe('a@b.test');
  });

  it('grades a typeless button as submit only inside a form', async () => {
    const outside = await snapshotAccessibility(
      fakeCdp({
        ax: [button],
        flattened: [
          { nodeId: 1, nodeName: 'BODY', backendNodeId: 1 },
          { nodeId: 2, nodeName: 'BUTTON', parentId: 1, backendNodeId: 9 },
        ],
      }),
    );
    expect(outside.nodes[0]?.submit).toBeUndefined();
    expect(outside.nodes[0]?.form).toBeUndefined();

    const inside = await snapshotAccessibility(
      fakeCdp({
        ax: [button],
        flattened: [
          { nodeId: 1, nodeName: 'FORM', backendNodeId: 1 },
          { nodeId: 2, nodeName: 'BUTTON', parentId: 1, backendNodeId: 9 },
        ],
      }),
    );
    expect(inside.nodes[0]).toMatchObject({ submit: true, form: true });
  });

  it('marks a snapshot unclassified when the DOM walk is truncated', async () => {
    const flattened = Array.from({ length: 4_001 }, (_entry, index) => ({
      nodeId: index + 1,
      nodeName: 'DIV',
      backendNodeId: index + 1,
    }));
    const result = await snapshotAccessibility(fakeCdp({ ax: [button], flattened }));
    expect(result.unclassified).toBe(true);
  });

  it('drops live values when the DOM tree could not be read', async () => {
    const result = await snapshotAccessibility(
      fakeCdp({
        ax: [
          {
            role: { value: 'textbox' },
            name: { value: 'Email' },
            backendDOMNodeId: 12,
            value: { value: 'a@b.test' },
          },
        ],
        flatError: 'DOM agent has not been enabled',
      }),
    );
    expect(result.unclassified).toBe(true);
    expect(result.nodes[0]?.value).toBeUndefined();
  });

  it('caps a live field value at the snapshot value limit', async () => {
    const result = await snapshotAccessibility(
      fakeCdp({
        ax: [
          {
            role: { value: 'textbox' },
            name: { value: 'Bio' },
            backendDOMNodeId: 12,
            value: { value: 'x'.repeat(300) },
          },
        ],
        flattened: [],
      }),
    );
    expect(result.nodes[0]?.value).toHaveLength(120);
  });
});

describe('frame safety', () => {
  it('refuses a ref inside a child frame instead of clicking top-level coordinates', async () => {
    const cdp: Cdp = {
      sendCommand: async (method) => {
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'MAIN' } } };
        if (method === 'Accessibility.getFullAXTree') {
          return {
            nodes: [
              {
                role: { value: 'button' },
                name: { value: 'Pay' },
                backendDOMNodeId: 21,
                frameId: 'CHILD',
              },
            ],
          };
        }
        return {};
      },
    };
    const outcome = await performAction(cdp, {
      action: 'click',
      ref: 1,
      role: 'button',
      name: 'Pay',
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toContain('iframe');
  });

  it('still acts on a node in the main frame', async () => {
    const methods: string[] = [];
    const cdp: Cdp = {
      sendCommand: async (method) => {
        methods.push(method);
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'MAIN' } } };
        if (method === 'Accessibility.getFullAXTree') {
          return {
            nodes: [
              {
                role: { value: 'button' },
                name: { value: 'Pay' },
                backendDOMNodeId: 21,
                frameId: 'MAIN',
              },
            ],
          };
        }
        if (method === 'DOM.getBoxModel')
          return { model: { content: [0, 0, 10, 0, 10, 10, 0, 10] } };
        return {};
      },
    };
    const outcome = await performAction(cdp, {
      action: 'click',
      ref: 1,
      role: 'button',
      name: 'Pay',
    });
    expect(outcome.ok).toBe(true);
    expect(methods).toContain('Input.dispatchMouseEvent');
  });
});

describe('performAction', () => {
  const ax = [
    { role: { value: 'button' }, name: { value: 'Send' }, backendDOMNodeId: 9 },
    {
      role: { value: 'button' },
      name: { value: 'Off' },
      backendDOMNodeId: 12,
      properties: [{ name: 'disabled', value: { value: true } }],
    },
  ];

  function recordingCdp(
    options: {
      ax?: unknown[];
      flattened?: unknown[];
      handle?: (method: string, params?: Record<string, unknown>) => unknown;
    } = {},
  ): { cdp: Cdp; calls: Array<{ method: string; params?: Record<string, unknown> }> } {
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    return {
      calls,
      cdp: {
        sendCommand: async (method, params) => {
          calls.push({ method, params });
          if (method === 'Accessibility.getFullAXTree') return { nodes: options.ax ?? ax };
          if (method === 'DOM.getFlattenedDocument') return { nodes: options.flattened ?? [] };
          if (method === 'DOM.getBoxModel')
            return { model: { content: [10, 20, 30, 20, 30, 40, 10, 40] } };
          return options.handle?.(method, params) ?? {};
        },
      },
    };
  }

  it('refuses a stale ref instead of acting on whatever moved into that slot', async () => {
    const { cdp, calls } = recordingCdp();
    const outcome = await performAction(cdp, {
      action: 'click',
      ref: 1,
      role: 'button',
      name: 'Different label',
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toContain('stale');
    expect(calls.some((call) => call.method === 'Input.dispatchMouseEvent')).toBe(false);
  });

  it('refuses input on a disabled control but still scrolls to it', async () => {
    const { cdp, calls } = recordingCdp();
    const refused = await performAction(cdp, {
      action: 'click',
      ref: 2,
      role: 'button',
      name: 'Off',
    });
    expect(refused.ok).toBe(false);
    expect(refused.reason).toContain('disabled');
    expect(calls.some((call) => call.method === 'Input.dispatchMouseEvent')).toBe(false);

    const skipped = await performAction(cdp, {
      action: 'scroll',
      ref: 2,
      role: 'button',
      name: 'Off',
    });
    expect(skipped.ok).toBe(true);
  });

  it('clicks at the box centre with real mouse events', async () => {
    const { cdp, calls } = recordingCdp();
    const outcome = await performAction(cdp, {
      action: 'click',
      ref: 1,
      role: 'button',
      name: 'Send',
    });
    expect(outcome.ok).toBe(true);
    const pressed = calls.find(
      (call) =>
        call.method === 'Input.dispatchMouseEvent' && call.params?.['type'] === 'mousePressed',
    );
    // The quad [10,20 30,20 30,40 10,40] centres on x 20, y 30.
    expect(pressed?.params).toMatchObject({ x: 20, y: 30, button: 'left', clickCount: 1 });
  });

  it('sends two press/release pairs for a double click', async () => {
    const { cdp, calls } = recordingCdp();
    await performAction(cdp, { action: 'doubleClick', ref: 1, role: 'button', name: 'Send' });
    const presses = calls.filter(
      (call) =>
        call.method === 'Input.dispatchMouseEvent' && call.params?.['type'] === 'mousePressed',
    );
    expect(presses.map((call) => call.params?.['clickCount'])).toEqual([1, 2]);
  });

  const textboxAx = [
    {
      role: { value: 'textbox' },
      name: { value: 'Email' },
      backendDOMNodeId: 12,
      value: { value: 'old@b.test' },
    },
  ];

  it('types by selecting all and inserting text into the focused field', async () => {
    const { cdp, calls } = recordingCdp({ ax: textboxAx });
    const outcome = await performAction(cdp, {
      action: 'type',
      ref: 1,
      role: 'textbox',
      name: 'Email',
      text: 'a@b.test',
    });
    expect(outcome.ok).toBe(true);
    expect(calls.some((call) => call.method === 'DOM.focus')).toBe(true);
    const selectAll = calls.find(
      (call) => call.method === 'Input.dispatchKeyEvent' && call.params?.['type'] === 'rawKeyDown',
    );
    expect(selectAll?.params).toMatchObject({
      key: 'a',
      code: 'KeyA',
      modifiers: process.platform === 'darwin' ? 4 : 2,
    });
    const inserted = calls.find((call) => call.method === 'Input.insertText');
    expect(inserted?.params).toEqual({ text: 'a@b.test' });
  });

  it('keeps existing text when replace is false', async () => {
    const { cdp, calls } = recordingCdp({ ax: textboxAx });
    const outcome = await performAction(cdp, {
      action: 'type',
      ref: 1,
      role: 'textbox',
      name: 'Email',
      text: 'more',
      replace: false,
    });
    expect(outcome.ok).toBe(true);
    expect(calls.some((call) => call.method === 'Input.dispatchKeyEvent')).toBe(false);
    expect(calls.some((call) => call.method === 'Input.insertText')).toBe(true);
  });

  it('refuses to type into a button', async () => {
    const { cdp, calls } = recordingCdp();
    const outcome = await performAction(cdp, {
      action: 'type',
      ref: 1,
      role: 'button',
      name: 'Send',
      text: 'nope',
    });
    expect(outcome.ok).toBe(false);
    expect(calls.some((call) => call.method === 'DOM.focus')).toBe(false);
    expect(calls.some((call) => call.method === 'Input.insertText')).toBe(false);
  });

  it('presses Enter with a char event and Control+a without one', async () => {
    const enter = recordingCdp({ ax: textboxAx });
    const enterOutcome = await performAction(enter.cdp, {
      action: 'press',
      ref: 1,
      role: 'textbox',
      name: 'Email',
      key: 'Enter',
    });
    expect(enterOutcome.ok).toBe(true);
    const enterDown = enter.calls.find(
      (call) => call.method === 'Input.dispatchKeyEvent' && call.params?.['type'] === 'rawKeyDown',
    );
    expect(enterDown?.params).toMatchObject({ key: 'Enter', windowsVirtualKeyCode: 13 });
    expect(
      enter.calls.some(
        (call) => call.method === 'Input.dispatchKeyEvent' && call.params?.['type'] === 'char',
      ),
    ).toBe(true);

    const chord = recordingCdp({ ax: textboxAx });
    const chordOutcome = await performAction(chord.cdp, {
      action: 'press',
      ref: 1,
      role: 'textbox',
      name: 'Email',
      key: 'Control+a',
    });
    expect(chordOutcome.ok).toBe(true);
    const chordDown = chord.calls.find(
      (call) => call.method === 'Input.dispatchKeyEvent' && call.params?.['type'] === 'rawKeyDown',
    );
    expect(chordDown?.params).toMatchObject({
      key: 'a',
      code: 'KeyA',
      windowsVirtualKeyCode: 65,
      modifiers: 2,
    });
    expect(
      chord.calls.some(
        (call) => call.method === 'Input.dispatchKeyEvent' && call.params?.['type'] === 'char',
      ),
    ).toBe(false);
  });

  it('refuses an unsupported key or modifier before focusing the target', async () => {
    const badKey = recordingCdp({ ax: textboxAx });
    const keyOutcome = await performAction(badKey.cdp, {
      action: 'press',
      ref: 1,
      role: 'textbox',
      name: 'Email',
      key: 'F13',
    });
    expect(keyOutcome.ok).toBe(false);
    expect(keyOutcome.reason).toContain('unsupported key');
    expect(badKey.calls.some((call) => call.method === 'DOM.focus')).toBe(false);

    const badModifier = recordingCdp({ ax: textboxAx });
    const modifierOutcome = await performAction(badModifier.cdp, {
      action: 'press',
      ref: 1,
      role: 'textbox',
      name: 'Email',
      key: 'Hyper+Enter',
    });
    expect(modifierOutcome.ok).toBe(false);
    expect(modifierOutcome.reason).toContain('unsupported modifier');
    expect(badModifier.calls.some((call) => call.method === 'DOM.focus')).toBe(false);
  });

  it('selects an option by value and refuses when no option matches', async () => {
    const comboboxAx = [
      { role: { value: 'combobox' }, name: { value: 'Country' }, backendDOMNodeId: 7 },
    ];
    const applied = recordingCdp({
      ax: comboboxAx,
      handle: (method) => {
        if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-7' } };
        if (method === 'Runtime.callFunctionOn') return { result: { value: true } };
        return {};
      },
    });
    const okOutcome = await performAction(applied.cdp, {
      action: 'select',
      ref: 1,
      role: 'combobox',
      name: 'Country',
      text: 'CA',
    });
    expect(okOutcome.ok).toBe(true);
    const appliedCall = applied.calls.find((entry) => entry.method === 'Runtime.callFunctionOn');
    expect(appliedCall?.params?.['objectId']).toBe('obj-7');
    expect(appliedCall?.params?.['arguments']).toEqual([{ value: 'CA' }]);

    const missing = recordingCdp({
      ax: comboboxAx,
      handle: (method) => {
        if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-7' } };
        if (method === 'Runtime.callFunctionOn') return { result: { value: false } };
        return {};
      },
    });
    const missingOutcome = await performAction(missing.cdp, {
      action: 'select',
      ref: 1,
      role: 'combobox',
      name: 'Country',
      text: 'XX',
    });
    expect(missingOutcome.ok).toBe(false);
    expect(missingOutcome.reason).toContain('no option matches');
  });

  it('right-clicks with the right button and hovers without pressing', async () => {
    const right = recordingCdp();
    await performAction(right.cdp, { action: 'rightClick', ref: 1, role: 'button', name: 'Send' });
    const pressed = right.calls.find(
      (call) =>
        call.method === 'Input.dispatchMouseEvent' && call.params?.['type'] === 'mousePressed',
    );
    expect(pressed?.params).toMatchObject({ button: 'right' });

    const hover = recordingCdp();
    const hoverOutcome = await performAction(hover.cdp, {
      action: 'hover',
      ref: 1,
      role: 'button',
      name: 'Send',
    });
    expect(hoverOutcome.ok).toBe(true);
    expect(
      hover.calls.some(
        (call) =>
          call.method === 'Input.dispatchMouseEvent' && call.params?.['type'] === 'mouseMoved',
      ),
    ).toBe(true);
    expect(
      hover.calls.some(
        (call) =>
          call.method === 'Input.dispatchMouseEvent' && call.params?.['type'] === 'mousePressed',
      ),
    ).toBe(false);
  });

  it('refuses a node the protocol places inside a frame owner', async () => {
    const { cdp, calls } = recordingCdp({
      handle: (method) =>
        method === 'DOM.getFrameOwner' ? { frameOwner: { backendNodeId: 99 } } : {},
    });
    const outcome = await performAction(cdp, {
      action: 'click',
      ref: 1,
      role: 'button',
      name: 'Send',
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toContain('iframe');
    expect(calls.some((call) => call.method === 'Input.dispatchMouseEvent')).toBe(false);
  });

  it('refuses when the live risk flags drift from the approved grading', async () => {
    const { cdp, calls } = recordingCdp({
      flattened: [
        { nodeId: 1, nodeName: 'FORM', backendNodeId: 1 },
        {
          nodeId: 2,
          nodeName: 'BUTTON',
          parentId: 1,
          backendNodeId: 9,
          attributes: ['type', 'submit'],
        },
      ],
    });
    const outcome = await performAction(cdp, {
      action: 'click',
      ref: 1,
      role: 'button',
      name: 'Send',
      backendId: 9,
      expectedSubmit: false,
      expectedPassword: false,
      expectedForm: false,
      expectedUnclassified: false,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toContain('risk flags changed');
    expect(calls.some((call) => call.method === 'Input.dispatchMouseEvent')).toBe(false);
  });

  it('refuses when the backend identity at the ref is a different node', async () => {
    const { cdp, calls } = recordingCdp();
    const outcome = await performAction(cdp, {
      action: 'click',
      ref: 1,
      role: 'button',
      name: 'Send',
      backendId: 999,
      expectedSubmit: false,
      expectedPassword: false,
      expectedForm: false,
      expectedUnclassified: false,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toContain('stale');
    expect(calls.some((call) => call.method === 'Input.dispatchMouseEvent')).toBe(false);
  });

  it('acts when identity and risk grading still match the live node', async () => {
    const { cdp, calls } = recordingCdp({
      flattened: [
        { nodeId: 1, nodeName: 'FORM', backendNodeId: 1 },
        {
          nodeId: 2,
          nodeName: 'BUTTON',
          parentId: 1,
          backendNodeId: 9,
          attributes: ['type', 'submit'],
        },
      ],
    });
    const outcome = await performAction(cdp, {
      action: 'click',
      ref: 1,
      role: 'button',
      name: 'Send',
      backendId: 9,
      expectedSubmit: true,
      expectedPassword: false,
      expectedForm: true,
      expectedUnclassified: false,
    });
    expect(outcome.ok).toBe(true);
    expect(
      calls.some(
        (call) =>
          call.method === 'Input.dispatchMouseEvent' && call.params?.['type'] === 'mousePressed',
      ),
    ).toBe(true);
  });

  it('refuses a click covered by another element and one outside the viewport', async () => {
    const covered = recordingCdp({
      handle: (method) => {
        if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-9' } };
        if (method === 'Runtime.callFunctionOn') return { result: { value: false } };
        return {};
      },
    });
    const coveredOutcome = await performAction(covered.cdp, {
      action: 'click',
      ref: 1,
      role: 'button',
      name: 'Send',
    });
    expect(coveredOutcome.ok).toBe(false);
    expect(coveredOutcome.reason).toContain('covers');
    expect(
      covered.calls.some(
        (call) =>
          call.method === 'Input.dispatchMouseEvent' && call.params?.['type'] === 'mousePressed',
      ),
    ).toBe(false);

    const offscreen = recordingCdp({
      handle: (method) =>
        method === 'Page.getLayoutMetrics'
          ? { cssLayoutViewport: { clientWidth: 10, clientHeight: 10 } }
          : {},
    });
    const offscreenOutcome = await performAction(offscreen.cdp, {
      action: 'click',
      ref: 1,
      role: 'button',
      name: 'Send',
    });
    expect(offscreenOutcome.ok).toBe(false);
    expect(offscreenOutcome.reason).toContain('outside the viewport');
  });
});

describe('waitFor', () => {
  it('treats a navigation mid-poll as not-yet instead of failing the wait', async () => {
    let polls = 0;
    const cdp: Cdp = {
      sendCommand: async (method) => {
        if (method === 'Runtime.evaluate') {
          polls += 1;
          // The first evaluate lands in a destroyed execution context, as a navigation does.
          if (polls === 1) throw new Error('Execution context was destroyed');
          return { result: { value: true } };
        }
        return {};
      },
    };
    const outcome = await waitFor(cdp, { for: 'text', value: 'Loaded', timeoutMs: 2_000 }, () => ({
      url: 'https://example.test/',
      title: 'Example',
      loading: false,
      canGoBack: false,
      canGoForward: false,
    }));
    expect(outcome.ok).toBe(true);
    expect(polls).toBeGreaterThan(1);
  });

  it('refuses a valueless url, title or text wait instead of matching vacuously', async () => {
    const cdp: Cdp = { sendCommand: async () => ({}) };
    const outcome = await waitFor(cdp, { for: 'title', timeoutMs: 2_000 }, () => ({
      url: 'https://example.test/',
      title: 'Example',
      loading: false,
      canGoBack: false,
      canGoForward: false,
    }));
    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toContain('value is required');
  });

  it('reports the observed state when the timeout expires', async () => {
    const cdp: Cdp = { sendCommand: async () => ({}) };
    const outcome = await waitFor(cdp, { for: 'title', value: 'Never', timeoutMs: 120 }, () => ({
      url: 'https://example.test/',
      title: 'Example',
      loading: false,
      canGoBack: false,
      canGoForward: false,
    }));
    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toContain('timed out');
    expect(outcome.state.title).toBe('Example');
  });
});
