import { workbenchMessages } from "./mmc-dock-messages.js";
const SPLIT_KEY = "codex-workbench-upper-ratio";
let nextWorkbenchId = 0;

// Workbench layout owns only structural state: upper-pane mode, MMC enable
// intent and lower-pane collapse. It never reads or writes chat, drafts or a
// transport/connection object, so connection churn cannot mutate the layout.
export function createWorkbenchLayout({
  container,
  upper,
  lower,
  document = globalThis.document,
  t,
  storage,
  viewWindow = document?.defaultView || globalThis.window,
  onUpperModeChange = () => {},
  onMmcEnabledChange = () => {}
} = {}) {
  if (!container || !upper || !lower) {
    throw new TypeError("createWorkbenchLayout requires container, upper and lower elements");
  }

  const messages = workbenchMessages.en;
  const state = { upperMode: "tree", mmcEnabled: false, lowerCollapsed: false };
  let disposed = false;
  let savedStorage = storage, preferredRatio = .5, dragging = null;
  let sizing = { availableHeight: 0, upperHeight: 0, min: 0, max: 0 };
  try {
    if (savedStorage === undefined) savedStorage = viewWindow?.localStorage;
    const raw = savedStorage?.getItem(SPLIT_KEY);
    const value = raw === null || raw === undefined || raw === "" ? NaN : Number(raw);
    if (Number.isFinite(value) && value > 0 && value < 1) preferredRatio = value;
  } catch { /* Storage is an optional visual preference, never a dependency. */ }

  function label(key) {
    try {
      const value = typeof t === "function" ? t(key) : undefined;
      if (typeof value === "string" && value !== "" && value !== key) return value;
    } catch {
      // Fall back to the bundled English label.
    }
    return messages[key] ?? key;
  }

  function node(tag, className, text) {
    const created = document.createElement(tag);
    if (className) created.className = className;
    if (text !== undefined) created.textContent = text;
    return created;
  }

  function button(action, text) {
    const created = node("button", `workbench-button workbench-${action}`);
    created.setAttribute("type", "button");
    created.setAttribute("data-workbench-action", action);
    created.textContent = text;
    return created;
  }

  // Adopt each host element exactly once: later state changes only touch
  // attributes, so preview/tree switching never resets embedded content.
  function adopt(element) {
    if (!element) return;
    if (element.parentNode === container) return;
    container.append(element);
  }

  const toolbar = node("div", "workbench-toolbar");
  toolbar.setAttribute("data-workbench-part", "toolbar");
  toolbar.setAttribute("role", "toolbar");
  toolbar.setAttribute("aria-label", label("workbench.toolbar"));
  const treeButton = button("mode-tree", label("workbench.tree"));
  treeButton.setAttribute("aria-pressed", "true");
  treeButton.setAttribute("aria-label", label("workbench.mode"));
  const previewButton = button("mode-preview", label("workbench.preview"));
  previewButton.setAttribute("aria-pressed", "false");
  previewButton.setAttribute("aria-label", label("workbench.mode"));
  const mmcButton = button("mmc-toggle", label("workbench.mmcOff"));
  mmcButton.setAttribute("aria-pressed", "false");
  mmcButton.setAttribute("aria-label", label("workbench.mmc"));
  const lowerButton = button("lower-toggle", label("workbench.lowerCollapse"));
  lowerButton.setAttribute("aria-expanded", "true");
  lowerButton.setAttribute("aria-label", label("workbench.lower"));
  toolbar.append(treeButton, previewButton, mmcButton, lowerButton);
  const splitter = node("div", "workbench-splitter");
  splitter.setAttribute("data-workbench-part", "splitter");
  splitter.setAttribute("role", "separator");
  splitter.setAttribute("aria-orientation", "horizontal");
  const instance = ++nextWorkbenchId;
  const generatedIds = [];
  for (const [element, suffix] of [[upper, "upper"], [lower, "lower"]]) {
    if (!element.getAttribute("id")) {
      const id = `workbench-${instance}-${suffix}`;
      element.setAttribute("id", id); generatedIds.push([element, id]);
    }
  }
  splitter.setAttribute("aria-controls", `${upper.getAttribute("id")} ${lower.getAttribute("id")}`);

  container.classList.add("workbench");
  container.setAttribute("data-workbench", "");
  container.setAttribute("data-workbench-upper-mode", state.upperMode);
  container.setAttribute("data-workbench-mmc", "false");
  container.setAttribute("data-workbench-lower", "expanded");
  upper.classList.add("workbench-upper");
  upper.setAttribute("data-workbench-part", "upper");
  upper.setAttribute("data-workbench-upper-mode", state.upperMode);
  upper.setAttribute("data-workbench-upper-expanded", "false");
  lower.classList.add("workbench-lower");
  lower.setAttribute("data-workbench-part", "lower");
  lower.setAttribute("data-workbench-lower", "expanded");

  container.append(toolbar);
  adopt(upper);
  adopt(splitter);
  adopt(lower);

  function saveRatio() {
    try { savedStorage?.setItem(SPLIT_KEY, String(preferredRatio)); } catch { /* Optional preference. */ }
  }

  function finishResize(event) {
    if (!dragging || (event?.pointerId !== undefined && event.pointerId !== dragging.id)) return;
    const id = dragging.id; dragging = null;
    container.classList.remove("workbench-resizing");
    try { if (splitter.hasPointerCapture?.(id)) splitter.releasePointerCapture(id); } catch { /* Already lost. */ }
    saveRatio();
  }

  function applySplit() {
    if (disposed) return;
    const available = state.mmcEnabled && !state.lowerCollapsed;
    if (!available) finishResize();
    splitter.hidden = !available; splitter.tabIndex = available ? 0 : -1;
    splitter.setAttribute("aria-hidden", available ? "false" : "true");
    splitter.setAttribute("aria-label", label("workbench.resize"));
    splitter.setAttribute("title", label("workbench.resizeHint"));
    if (!available) {
      container.style?.removeProperty?.("--workbench-upper-row");
      return;
    }
    const height = Math.max(0, (container.getBoundingClientRect?.().height || 0) -
      (toolbar.getBoundingClientRect?.().height || 0) - (splitter.getBoundingClientRect?.().height || 12));
    if (!height) return;
    const min = Math.min(96, height * .25), max = Math.max(min, height - Math.min(180, height * .5));
    const upperHeight = Math.max(min, Math.min(max, preferredRatio * height));
    sizing = { availableHeight: height, upperHeight, min, max };
    container.style?.setProperty?.("--workbench-upper-row", `${upperHeight}px`);
    splitter.setAttribute("aria-valuemin", String(Math.round(min)));
    splitter.setAttribute("aria-valuemax", String(Math.round(max)));
    splitter.setAttribute("aria-valuenow", String(Math.round(upperHeight)));
    const upperPercent = Math.round(upperHeight / height * 100);
    const format = label("workbench.resizeValue");
    splitter.setAttribute("aria-valuetext", format.replace("{upper}", String(upperPercent)).replace("{lower}", String(100 - upperPercent)));
  }

  function setUpperHeight(height, persist = false) {
    if (disposed || splitter.hidden || !sizing.availableHeight || !Number.isFinite(height)) return;
    preferredRatio = Math.max(sizing.min, Math.min(sizing.max, height)) / sizing.availableHeight;
    applySplit(); if (persist) saveRatio();
  }

  function onPointerDown(event) {
    if (disposed || splitter.hidden || dragging || event.button > 0 || event.isPrimary === false) return;
    applySplit(); if (!sizing.availableHeight) return;
    event.preventDefault();
    splitter.focus?.({ preventScroll: true });
    dragging = { id: event.pointerId, startY: event.clientY, height: sizing.upperHeight };
    try { splitter.setPointerCapture?.(event.pointerId); } catch { /* Window listeners cover uncaptured drags. */ }
    container.classList.add("workbench-resizing");
  }
  function onPointerMove(event) {
    if (dragging && dragging.id === event.pointerId) {
      event.preventDefault(); setUpperHeight(dragging.height + event.clientY - dragging.startY);
    }
  }
  function onSplitKey(event) {
    if (event.key === "Escape" && dragging) { event.preventDefault(); finishResize(); return; }
    if (disposed || splitter.hidden || !["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"].includes(event.key)) return;
    event.preventDefault(); applySplit();
    const delta = event.key.startsWith("Page") ? 64 : 20;
    setUpperHeight(event.key === "Home" ? sizing.min : event.key === "End" ? sizing.max :
      sizing.upperHeight + (["ArrowUp", "PageUp"].includes(event.key) ? -delta : delta), true);
  }
  function resetSplit() { if (!disposed && !splitter.hidden) { preferredRatio = .5; applySplit(); saveRatio(); } }
  function onResize() { finishResize(); applySplit(); }
  splitter.addEventListener("pointerdown", onPointerDown);
  splitter.addEventListener("lostpointercapture", finishResize);
  splitter.addEventListener("keydown", onSplitKey);
  splitter.addEventListener("dblclick", resetSplit);
  for (const [name, fn] of [["pointermove", onPointerMove], ["pointerup", finishResize], ["pointercancel", finishResize], ["blur", finishResize], ["resize", onResize]]) viewWindow?.addEventListener?.(name, fn);
  const Observer = viewWindow?.ResizeObserver || globalThis.ResizeObserver;
  const observer = typeof Observer === "function" ? new Observer(() => applySplit()) : null;
  observer?.observe(container); observer?.observe(toolbar);

  function applyUpperMode() {
    container.setAttribute("data-workbench-upper-mode", state.upperMode);
    upper.setAttribute("data-workbench-upper-mode", state.upperMode);
    treeButton.setAttribute("aria-pressed", state.upperMode === "tree" ? "true" : "false");
    previewButton.setAttribute("aria-pressed", state.upperMode === "preview" ? "true" : "false");
  }

  function applyMmc() {
    container.setAttribute("data-workbench-mmc", state.mmcEnabled ? "true" : "false");
    mmcButton.setAttribute("aria-pressed", state.mmcEnabled ? "true" : "false");
    mmcButton.textContent = label(state.mmcEnabled ? "workbench.mmcOn" : "workbench.mmcOff");
    applySplit();
  }

  function applyLower() {
    const collapsed = state.lowerCollapsed;
    container.setAttribute("data-workbench-lower", collapsed ? "collapsed" : "expanded");
    lower.setAttribute("data-workbench-lower", collapsed ? "collapsed" : "expanded");
    upper.setAttribute("data-workbench-upper-expanded", collapsed ? "true" : "false");
    lowerButton.setAttribute("aria-expanded", collapsed ? "false" : "true");
    lowerButton.textContent = label(collapsed ? "workbench.lowerExpand" : "workbench.lowerCollapse");
    applySplit();
  }

  function notifyUpperMode() {
    try {
      onUpperModeChange(state.upperMode);
    } catch {
      // A throwing host callback must not corrupt layout state.
    }
  }

  function notifyMmc() {
    try {
      onMmcEnabledChange(state.mmcEnabled);
    } catch {
      // A throwing host callback must not corrupt layout state.
    }
  }

  function getState() {
    return {
      upperMode: state.upperMode,
      mmcEnabled: state.mmcEnabled,
      lowerCollapsed: state.lowerCollapsed
    };
  }
  function refreshLabels() {
    treeButton.textContent=label("workbench.tree");previewButton.textContent=label("workbench.preview");
    toolbar.setAttribute("aria-label",label("workbench.toolbar"));
    for(const control of [treeButton,previewButton])control.setAttribute("aria-label",label("workbench.mode"));
    mmcButton.setAttribute("aria-label",label("workbench.mmc"));lowerButton.setAttribute("aria-label",label("workbench.lower"));
    applyMmc();applyLower();
  }

  function setUpperMode(mode) {
    if (disposed) return false;
    if (mode !== "tree" && mode !== "preview") return false;
    if (mode === state.upperMode) {
      applyUpperMode();
      return true;
    }
    state.upperMode = mode;
    applyUpperMode();
    notifyUpperMode();
    return true;
  }

  function setMmcEnabled(next) {
    if (disposed) return false;
    const value = next === true;
    if (value === state.mmcEnabled) {
      applyMmc();
      return true;
    }
    state.mmcEnabled = value;
    applyMmc();
    notifyMmc();
    return true;
  }

  function toggleLower() {
    if (disposed) return;
    state.lowerCollapsed = !state.lowerCollapsed;
    applyLower();
  }

  function onTreeClick() {
    setUpperMode("tree");
  }

  function onPreviewClick() {
    setUpperMode("preview");
  }

  function onMmcClick() {
    setMmcEnabled(!state.mmcEnabled);
  }

  treeButton.addEventListener("click", onTreeClick);
  previewButton.addEventListener("click", onPreviewClick);
  mmcButton.addEventListener("click", onMmcClick);
  lowerButton.addEventListener("click", toggleLower);

  applyUpperMode();
  applyMmc();
  applyLower();

  function dispose() {
    if (disposed) return;
    finishResize();
    disposed = true;
    observer?.disconnect();
    for (const [name, fn] of [["pointermove", onPointerMove], ["pointerup", finishResize], ["pointercancel", finishResize], ["blur", finishResize], ["resize", onResize]]) viewWindow?.removeEventListener?.(name, fn);
    splitter.removeEventListener("pointerdown", onPointerDown); splitter.removeEventListener("lostpointercapture", finishResize);
    splitter.removeEventListener("keydown", onSplitKey); splitter.removeEventListener("dblclick", resetSplit);
    splitter.remove(); container.classList.remove("workbench-resizing"); container.style?.removeProperty?.("--workbench-upper-row");
    for (const [element, id] of generatedIds) if (element.getAttribute("id") === id) element.removeAttribute("id");
    treeButton.removeEventListener("click", onTreeClick);
    previewButton.removeEventListener("click", onPreviewClick);
    mmcButton.removeEventListener("click", onMmcClick);
    lowerButton.removeEventListener("click", toggleLower);
    toolbar.remove();
    for (const name of ["data-workbench", "data-workbench-upper-mode", "data-workbench-mmc", "data-workbench-lower"]) {
      container.removeAttribute(name);
    }
    container.classList.remove("workbench");
    upper.removeAttribute("data-workbench-part");
    upper.removeAttribute("data-workbench-upper-mode");
    upper.removeAttribute("data-workbench-upper-expanded");
    upper.classList.remove("workbench-upper");
    lower.removeAttribute("data-workbench-part");
    lower.removeAttribute("data-workbench-lower");
    lower.classList.remove("workbench-lower");
  }

  return { setUpperMode, setMmcEnabled, getState, getSplitState: () => ({ preferredRatio, ...sizing }), refreshLabels, dispose };
}
