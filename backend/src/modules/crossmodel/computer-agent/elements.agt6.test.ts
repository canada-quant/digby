/**
 * AGT-6 — labelled UI elements: ingestion (macOS AX + Windows UIA into ONE
 * shape), set-of-marks ids, the model-facing list, and the id → dispatch plan.
 *
 * Pure module — no mocks.
 */

import {
  normalizeAxElements,
  flattenUiaTree,
  buildElementSet,
  elementSetFromObservation,
  renderElementList,
  renderElementLine,
  marksFor,
  planElementAction,
  normalizeElementId,
  projectFrameToBox,
  isSecureElement,
  uiaPatternsForRole,
  ELEMENT_LIST_CAP,
  ELEMENT_LIST_MARKER,
  ELEMENT_INGEST_HARD_CAP,
} from "./elements";

const IMG = { imageWidth: 1568, imageHeight: 1018 };

const axEl = (over: Record<string, unknown> = {}) => ({
  ref: "ax:4242:w.0.3",
  role: "AXButton",
  title: "Send",
  frame: { x: 100, y: 200, w: 80, h: 30 },
  box: { x: 104, y: 207, w: 83, h: 31 },
  enabled: true,
  actions: ["AXPress", "AXShowMenu"],
  ...over,
});

const UIA_TREE = {
  name: "Settings",
  role: "window",
  automation_id: "",
  runtime_id: [1],
  rect: { x: 0, y: 0, w: 800, h: 600 },
  focused: false,
  children: [
    { name: "Apply", role: "button", automation_id: "apply", runtime_id: [42, 7], rect: { x: 600, y: 540, w: 80, h: 30 }, focused: false, children: [] },
    { name: "Dark mode", role: "check box", automation_id: "", runtime_id: [42, 8], rect: { x: 20, y: 100, w: 120, h: 20 }, focused: false, children: [] },
    { name: "Password", role: "edit", automation_id: "pw", runtime_id: [42, 9], rect: { x: 20, y: 140, w: 200, h: 24 }, focused: true, value: "hunter2", children: [] },
    { name: "Search", role: "edit", automation_id: "q", runtime_id: [42, 10], rect: { x: 20, y: 180, w: 200, h: 24 }, focused: false, value: "fonts", children: [] },
    { name: "[+3 more children elided (node budget)]", role: "elision", automation_id: "", runtime_id: [], rect: { x: 0, y: 0, w: 0, h: 0 }, focused: false, children: [] },
  ],
};

describe("ingestion — macOS AX elements", () => {
  it("validates refs, roles, actions, frames and boxes; drops malformed entries", () => {
    const out = normalizeAxElements(
      [
        axEl(),
        axEl({ ref: "ax:4242:w.0.4;rm -rf", title: "evil" }),
        axEl({ ref: "ax:4242:w.0.5", role: "" }),
        axEl({ ref: "ax:4242:w.0.6", actions: ["AXPress", "Name:Copy\nTarget:0x0", 7, "AXPress"] }),
        null,
        "junk",
      ],
      IMG,
    );
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ source: "ax", ref: "ax:4242:w.0.3", role: "AXButton", name: "Send", enabled: true, focused: false, actions: ["AXPress", "AXShowMenu"] });
    expect(out[1].actions).toEqual(["AXPress"]);
  });

  it("PRIVACY: a secure text field loses its value no matter what the agent sent", () => {
    const out = normalizeAxElements(
      [
        axEl({ ref: "ax:1:w.1", role: "AXTextField", subrole: "AXSecureTextField", title: "Password", value: "hunter2", actions: [] }),
        axEl({ ref: "ax:1:w.2", role: "AXSecureTextField", value: "hunter2", actions: [] }),
        axEl({ ref: "ax:1:w.3", role: "AXTextField", secure: true, value: "hunter2", actions: [] }),
      ],
      IMG,
    );
    expect(out).toHaveLength(3);
    for (const e of out) {
      expect(e.secure).toBe(true);
      expect("value" in e).toBe(false);
    }
    expect(JSON.stringify(out)).not.toContain("hunter2");
  });

  it("bounds the ingest count and every text field", () => {
    const many = Array.from({ length: ELEMENT_INGEST_HARD_CAP + 50 }, (_, i) => axEl({ ref: `ax:1:w.${i}`, title: "t".repeat(500) }));
    const out = normalizeAxElements(many, IMG);
    expect(out).toHaveLength(ELEMENT_INGEST_HARD_CAP);
    expect(out[0].name.length).toBeLessThanOrEqual(120);
  });

  it("clips boxes to the image and drops boxes entirely off it", () => {
    const out = normalizeAxElements([axEl({ box: { x: 1500, y: 1000, w: 200, h: 200 } }), axEl({ ref: "ax:1:w.9", box: { x: 5000, y: 0, w: 10, h: 10 } })], IMG);
    expect(out[0].box).toEqual({ x: 1500, y: 1000, w: 68, h: 18 });
    expect(out[1].box).toBeUndefined();
  });
});

describe("ingestion — Windows UIA tree (shared with AX)", () => {
  it("flattens the UiaNode tree: skips elision markers, maps roles to patterns, never carries a password value", () => {
    const out = flattenUiaTree(UIA_TREE);
    const byName = Object.fromEntries(out.map((e) => [e.name, e]));
    expect(Object.keys(byName)).toEqual(["Settings", "Apply", "Dark mode", "Password", "Search"]);
    expect(byName.Apply).toMatchObject({ source: "uia", runtimeId: [42, 7], actions: ["invoke", "focus"] });
    expect(byName["Dark mode"].actions).toEqual(["toggle", "focus"]);
    expect(byName.Password.secure).toBe(true);
    expect(byName.Password.value).toBeUndefined();
    expect(byName.Search.value).toBe("fonts");
    // No virtual-screen origin → no box (a projection could land on the wrong monitor).
    expect(out.every((e) => e.box === undefined)).toBe(true);
  });

  it("projects UIA rects onto the frame ONLY when the origin is known", () => {
    const out = flattenUiaTree(UIA_TREE, { originKnown: true, originX: -1920, originY: 0, screenWidth: 3840, screenHeight: 1080, imageWidth: 1568, imageHeight: 441 });
    const apply = out.find((e) => e.name === "Apply")!;
    expect(apply.box).toEqual(projectFrameToBox({ x: 600, y: 540, w: 80, h: 30 }, { originX: -1920, originY: 0, screenWidth: 3840, screenHeight: 1080, imageWidth: 1568, imageHeight: 441 })!);
    expect(apply.box!.x).toBe(1029);
  });

  it("uiaPatternsForRole + isSecureElement cover the common roles", () => {
    expect(uiaPatternsForRole("ComboBox")).toEqual(["expand", "focus"]);
    expect(uiaPatternsForRole("list item")).toEqual(["select", "focus"]);
    expect(uiaPatternsForRole("pane")).toEqual([]);
    expect(isSecureElement("edit", undefined, "Kennwort", "uia")).toBe(true);
    expect(isSecureElement("edit", undefined, "Search", "uia")).toBe(false);
    expect(isSecureElement("AXTextField", "AXSecureTextField")).toBe(true);
  });
});

describe("set-of-marks ids + the list the model reads", () => {
  it("assigns ids 1..n in tree order and keeps only elements on the frame (AX)", () => {
    const set = buildElementSet(normalizeAxElements([axEl(), axEl({ ref: "ax:1:w.1", title: "Off-screen", box: undefined }), axEl({ ref: "ax:1:w.2", title: "Cancel", box: { x: 10, y: 10, w: 50, h: 20 } })], IMG), { source: "ax", app: "Mail", ...IMG })!;
    expect(set.elements.map((e) => [e.id, e.name])).toEqual([["1", "Send"], ["2", "Cancel"]]);
    expect(set.positionsAvailable).toBe(true);
    expect(set.app).toBe("Mail");
  });

  it("keeps every element when NONE could be placed (geometry unknown) and says so", () => {
    const set = buildElementSet(normalizeAxElements([axEl({ box: undefined }), axEl({ ref: "ax:1:w.1", title: "B", box: undefined })], IMG), { source: "ax" })!;
    expect(set.elements).toHaveLength(2);
    expect(set.positionsAvailable).toBe(false);
    expect(renderElementList(set)).toContain("positions unavailable for this frame");
  });

  it("caps the list, keeping actionable elements over plain text", () => {
    const text = Array.from({ length: 200 }, (_, i) => axEl({ ref: `ax:1:w.${i}`, role: "AXStaticText", title: `label ${i}`, actions: [] }));
    const buttons = Array.from({ length: 20 }, (_, i) => axEl({ ref: `ax:1:w.${500 + i}`, title: `button ${i}` }));
    const set = buildElementSet(normalizeAxElements([...text, ...buttons], IMG), { source: "ax" })!;
    expect(set.elements).toHaveLength(ELEMENT_LIST_CAP);
    expect(set.total).toBe(220);
    expect(set.elements.filter((e) => e.role === "AXButton")).toHaveLength(20);
  });

  it("renders one compact line per element with the marker header", () => {
    const set = buildElementSet(normalizeAxElements([
      axEl(),
      axEl({ ref: "ax:1:w.1", role: "AXTextField", title: "To", value: "pat@example.com", focused: true, actions: ["AXConfirm"] }),
      axEl({ ref: "ax:1:w.2", role: "AXTextField", subrole: "AXSecureTextField", title: "Password", value: "x", actions: [] }),
      axEl({ ref: "ax:1:w.3", role: "AXButton", subrole: "AXCloseButton", title: "", description: "close", enabled: false }),
    ], IMG), { source: "ax", app: "Mail", ...IMG })!;
    const text = renderElementList(set);
    expect(text.startsWith(`${ELEMENT_LIST_MARKER} in Mail (4;`)).toBe(true);
    expect(text).toContain('[1] button "Send" @(104,207 83×31) — press, show_menu');
    expect(text).toContain('[2] text field "To" @(104,207 83×31) value="pat@example.com" focused — confirm');
    expect(text).toContain('[3] text field (secure text field) "Password" @(104,207 83×31) [secure field — value hidden]');
    expect(text).toContain('[4] button (close button) "close" @(104,207 83×31) disabled — press, show_menu');
    expect(renderElementLine(set.elements[0])).toBe('[1] button "Send" @(104,207 83×31) — press, show_menu');
  });

  it("bounds the rendered list by characters", () => {
    const many = Array.from({ length: 150 }, (_, i) => axEl({ ref: `ax:1:w.${i}`, title: `a fairly long button title number ${i} `.repeat(3) }));
    const set = buildElementSet(normalizeAxElements(many, IMG), { source: "ax" })!;
    const text = renderElementList(set, 2000);
    expect(text.length).toBeLessThanOrEqual(2100);
    expect(text).toMatch(/\[\+\d+ more labelled elements not shown — context budget\]$/);
  });

  it("marks: actionable elements with a box, larger first, slivers skipped", () => {
    const set = buildElementSet(normalizeAxElements([
      axEl({ box: { x: 0, y: 0, w: 10, h: 10 } }),
      axEl({ ref: "ax:1:w.1", box: { x: 0, y: 0, w: 300, h: 100 } }),
      axEl({ ref: "ax:1:w.2", role: "AXStaticText", actions: [], box: { x: 0, y: 0, w: 300, h: 100 } }),
      axEl({ ref: "ax:1:w.3", box: { x: 0, y: 0, w: 2, h: 2 } }),
    ], IMG), { source: "ax" })!;
    expect(marksFor(set).map((m) => m.label)).toEqual(["2", "1"]);
    expect(marksFor(null)).toEqual([]);
  });

  it("observation → set: Mac frames replace or CLEAR; Windows frames keep the uia set; uia_tree replaces", () => {
    const macObs = { ok: true, action: "screenshot", screenshotBase64: "QUJD", ...IMG, elements: [axEl()], axApp: "Mail", frame: { seq: 4 } };
    const set = elementSetFromObservation(macObs, "macos")!;
    expect(set.source).toBe("ax");
    expect(set.frameSeq).toBe(4);
    expect(elementSetFromObservation({ ok: true, action: "screenshot", screenshotBase64: "QUJD" }, "macos")).toBeNull();
    expect(elementSetFromObservation({ ok: true, action: "screenshot", screenshotBase64: "QUJD" }, "windows")).toBeUndefined();
    expect(elementSetFromObservation({ ok: false, action: "click" }, "macos")).toBeUndefined();
    const uia = elementSetFromObservation({ ok: true, action: "uia_tree", tree: UIA_TREE }, "windows")!;
    expect(uia.source).toBe("uia");
    expect(uia.elements.find((e) => e.name === "Apply")!.runtimeId).toEqual([42, 7]);
  });
});

describe("id → dispatch plan (click_element / press / set_value)", () => {
  const macSet = buildElementSet(normalizeAxElements([
    axEl(),
    axEl({ ref: "ax:1:w.1", role: "AXTextField", title: "To", actions: ["AXConfirm"] }),
    axEl({ ref: "ax:1:w.2", role: "AXTextField", subrole: "AXSecureTextField", title: "Password", actions: [] }),
    axEl({ ref: "ax:1:w.3", role: "AXCell", title: "Row", actions: [] }),
    axEl({ ref: "ax:1:w.4", title: "Disabled", enabled: false }),
  ], IMG), { source: "ax", ...IMG })!;
  const winSet = elementSetFromObservation({ ok: true, action: "uia_tree", tree: UIA_TREE }, "windows")!;

  it("normalizes the id forms a model sends", () => {
    expect(normalizeElementId("12")).toBe("12");
    expect(normalizeElementId(12)).toBe("12");
    expect(normalizeElementId("[12]")).toBe("12");
    expect(normalizeElementId("e7")).toBe("7");
    expect(normalizeElementId("012")).toBe("12");
    expect(normalizeElementId("twelve")).toBeNull();
    expect(normalizeElementId(undefined)).toBeNull();
  });

  it("macOS: a plain click on a pressable element is AXPress (with a box-centre fallback)", () => {
    const p = planElementAction(macSet, { name: "click_element", id: "1" });
    expect(p).toEqual({ ok: true, element: expect.objectContaining({ id: "1", source: "ax", ref: "ax:4242:w.0.3", axAction: "AXPress", coordinateFallback: true, centre: { x: 146, y: 223 } }) });
  });

  it("macOS: right/double clicks and non-pressable elements become a real click at the element's fresh centre", () => {
    const r = planElementAction(macSet, { name: "click_element", id: "1", button: "right" });
    expect(r.ok && r.element).toMatchObject({ axAction: "click", button: "right", clicks: 1 });
    const cell = planElementAction(macSet, { name: "click_element", id: "4" });
    expect(cell.ok && cell.element).toMatchObject({ axAction: "click", button: "left", clicks: 1 });
  });

  it("macOS: press maps friendly names to AX actions and refuses unsupported ones", () => {
    expect(planElementAction(macSet, { name: "press", id: 1, action: "show_menu" })).toMatchObject({ ok: true, element: { axAction: "AXShowMenu" } });
    expect(planElementAction(macSet, { name: "press", id: 1 })).toMatchObject({ ok: true, element: { axAction: "AXPress" } });
    const bad = planElementAction(macSet, { name: "press", id: 2, action: "AXIncrement" });
    expect(bad).toEqual({ ok: false, error: expect.stringContaining("does not support AXIncrement") });
    expect(planElementAction(macSet, { name: "press", id: 5 })).toEqual({ ok: false, error: expect.stringContaining("disabled") });
  });

  it("set_value: AX set on a normal field; REFUSED on a secure field; value required", () => {
    expect(planElementAction(macSet, { name: "set_value", id: "2", value: "pat@example.com" })).toMatchObject({ ok: true, element: { axAction: "set_value" } });
    const secure = planElementAction(macSet, { name: "set_value", id: "3", value: "hunter2" });
    expect(secure).toEqual({ ok: false, error: expect.stringContaining("secure (password) field") });
    expect(planElementAction(macSet, { name: "set_value", id: "2" })).toEqual({ ok: false, error: expect.stringContaining("requires value") });
  });

  it("unknown / missing ids and a missing list are refused with the fix named", () => {
    expect(planElementAction(macSet, { name: "click_element", id: "99" })).toEqual({ ok: false, error: expect.stringContaining("No element [99]") });
    expect(planElementAction(macSet, { name: "click_element", id: undefined })).toEqual({ ok: false, error: expect.stringContaining("requires id") });
    expect(planElementAction(null, { name: "click_element", id: "1" })).toEqual({ ok: false, error: expect.stringContaining("needs a labelled element list") });
  });

  it("Windows parity: click → the role's UIA pattern over the existing uia_invoke wire", () => {
    const apply = winSet.elements.find((e) => e.name === "Apply")!;
    const dark = winSet.elements.find((e) => e.name === "Dark mode")!;
    const search = winSet.elements.find((e) => e.name === "Search")!;
    expect(planElementAction(winSet, { name: "click_element", id: apply.id })).toMatchObject({ ok: true, element: { source: "uia", runtimeId: [42, 7], uiaPattern: "invoke", coordinateFallback: false } });
    expect(planElementAction(winSet, { name: "click_element", id: dark.id })).toMatchObject({ ok: true, element: { uiaPattern: "toggle" } });
    expect(planElementAction(winSet, { name: "click_element", id: search.id })).toMatchObject({ ok: true, element: { uiaPattern: "focus" } });
    expect(planElementAction(winSet, { name: "press", id: dark.id, action: "toggle" })).toMatchObject({ ok: true, element: { uiaPattern: "toggle" } });
    expect(planElementAction(winSet, { name: "set_value", id: search.id, value: "x" })).toMatchObject({ ok: true, element: { uiaPattern: "set_value" } });
  });

  it("Windows: a right-click with no known position is refused (no guessed coordinates)", () => {
    const apply = winSet.elements.find((e) => e.name === "Apply")!;
    expect(planElementAction(winSet, { name: "click_element", id: apply.id, button: "right" })).toEqual({ ok: false, error: expect.stringContaining("position on the screenshot is unknown") });
    const pw = winSet.elements.find((e) => e.name === "Password")!;
    expect(planElementAction(winSet, { name: "set_value", id: pw.id, value: "x" })).toEqual({ ok: false, error: expect.stringContaining("secure (password) field") });
  });
});
