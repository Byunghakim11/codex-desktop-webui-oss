import { mmcDockMessages } from "./mmc-dock-messages.js";

// One shared registration attempt: the host owns message storage and may
// already have this bundle, so a throw is never fatal for the dock.
let messagesRegisteredOnce = false;

// A remote target is an HTTPS URL without userinfo, query or fragment. Real
// URLs are injected later from authenticated private runtime config; the dock
// only ever accepts the already-resolved value.
export function isValidMmcTargetUrl(value) {
  if (typeof value !== "string") return false;
  const text = value.trim();
  if (text === "") return false;
  if (text.includes("?")) return false;
  if (text.includes("#")) return false;
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username !== "" || parsed.password !== "") return false;
  if (parsed.search !== "" || parsed.hash !== "") return false;
  if (parsed.hostname === "") return false;
  return true;
}

// Enabled intent, fullscreen, page load and access availability are four
// separate facts. "Page loaded" is never promoted to "remote control
// connected"; that confirmation belongs to the embedding product gate.
export function createMmcDock({
  container,
  document = globalThis.document,
  t,
  registerMessages,
  viewWindow = document?.defaultView || globalThis.window,
  confirmConnect = message => viewWindow?.confirm?.(message) === true,
  onEnabledChange = () => {},
  onFeedback = () => {}
} = {}) {
  if (typeof registerMessages === "function" && !messagesRegisteredOnce) {
    messagesRegisteredOnce = true;
    try {
      registerMessages(mmcDockMessages);
    } catch {
      // Registration belongs to the host; bundled English still labels the UI.
    }
  }

  const messages = mmcDockMessages.en;
  const state = {
    enabled: false,
    fullscreen: false,
    pageLoad: "idle",
    accessAvailable: true,
    remoteStatus: null,
    needsResume: false,
    target: null
  };
  let disposed = false;
  let frame = null;
  let frameListeners = null;
  let remoteGeneration = null;
  let connectIntentPending = false;
  const remoteStatuses = new Set(['connecting','connected','disconnected','auth-required','permission-denied','ticket-error','new-session-required']);
  function parentOrigin(){try{const value=viewWindow?.location?.origin;return new URL(value).protocol==='https:'?value:null;}catch{return null;}}
  const viewerUrl=()=>state.target?.embedUrl||state.target?.url;
  function consent(){if(!state.target?.embedUrl)return true;try{return confirmConnect(label('mmc.newSessionConfirm'))===true;}catch{return false;}}

  function label(key) {
    try {
      const value = typeof t === "function" ? t(key) : undefined;
      if (typeof value === "string" && value !== "" && value !== key) return value;
    } catch {
      // Fall back to the bundled English label.
    }
    return messages[key] ?? key;
  }

  function feedback(kind, code) {
    try {
      onFeedback({ kind, code, label: label(code) });
    } catch {
      // Feedback is advisory; a broken listener must not break the dock.
    }
  }

  function notifyEnabled() {
    try {
      onEnabledChange(state.enabled);
    } catch {
      // The host owns reaction; the dock state is already applied.
    }
  }

  function node(tag, className, text) {
    const created = document.createElement(tag);
    if (className) created.className = className;
    if (text !== undefined) created.textContent = text;
    return created;
  }

  // Build the chrome exactly once. Every later update is attribute/text only,
  // so error cycles and fullscreen changes never allocate nodes.
  const root = node("section", "mmc-dock");
  root.setAttribute("data-mmc-dock", "");
  const header = node("div", "mmc-dock-header");
  const title = node("strong", "mmc-dock-title", label("mmc.title"));
  const status = node("span", "mmc-dock-status");
  status.setAttribute("data-mmc-status", "");
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  const toggle = node("button", "mmc-dock-toggle");
  toggle.setAttribute("type", "button");
  toggle.setAttribute("data-mmc-action", "toggle");
  const fullscreenButton = node("button", "mmc-dock-fullscreen");
  fullscreenButton.setAttribute("type", "button");
  fullscreenButton.setAttribute("data-mmc-action", "fullscreen");
  const openLink = node("a", "mmc-dock-open");
  openLink.setAttribute("data-mmc-action", "open");
  openLink.setAttribute("target", "_blank");
  openLink.setAttribute("rel", "noopener noreferrer");
  openLink.setAttribute("referrerpolicy", "no-referrer");
  const reconnectButton = node("button", "mmc-dock-reconnect");
  reconnectButton.setAttribute("type", "button");
  reconnectButton.setAttribute("data-mmc-action", "reconnect");
  const loginLink=node('a','mmc-dock-open');loginLink.setAttribute('data-mmc-action','login');loginLink.setAttribute('target','_blank');loginLink.setAttribute('rel','noopener noreferrer');loginLink.setAttribute('referrerpolicy','no-referrer');loginLink.hidden=true;
  header.append(title, status, toggle, loginLink, openLink, reconnectButton, fullscreenButton);
  const viewer = node("div", "mmc-dock-viewer");
  root.append(header, viewer);
  container.append(root);

  function syncFullscreenFromDocument() {
    const active = document.fullscreenElement || document.webkitFullscreenElement || null;
    const next = Boolean(active && active === container);
    if (next !== state.fullscreen) {
      state.fullscreen = next;
      render();
    }
  }

  function handleFullscreenError() {
    syncFullscreenFromDocument();
    feedback("error", "mmc.fullscreenError");
  }

  document.addEventListener("fullscreenchange", syncFullscreenFromDocument);
  document.addEventListener("webkitfullscreenchange", syncFullscreenFromDocument);
  document.addEventListener("fullscreenerror", handleFullscreenError);

  function handleFrameLoad() {
    if (disposed) return;
    // A load event only proves the page document loaded. It says nothing about
    // remote control, which is measured elsewhere.
    state.pageLoad = "loaded";
    render();
  }

  function handleFrameError() {
    if (disposed) return;
    state.pageLoad = "error";
    render();
  }

  function removeFrame() {
    connectIntentPending = false;
    if (!frame) return;
    frame.removeEventListener("load", frameListeners.load);
    frame.removeEventListener("error", frameListeners.error);
    frame.remove();
    frame = null;
    frameListeners = null;
    remoteGeneration = null;
    try {
      viewer.replaceChildren();
    } catch {
      // The viewer may already be detached.
    }
  }

  // The exact same-origin integrated viewer may use gesture-gated clipboard
  // controls. Browser permission prompts still apply; other sensors stay denied.
  function createFrame() {
    const created = document.createElement("iframe");
    created.className = "mmc-dock-frame";
    created.setAttribute("src", viewerUrl());
    created.setAttribute("title", label("mmc.frameTitle"));
    created.setAttribute("allow", state.target.embedUrl?"fullscreen; camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'self'; clipboard-write 'self'":"fullscreen");
    const sandbox = "allow-scripts allow-same-origin allow-forms";
    created.setAttribute("sandbox", state.target.embedUrl ? `${sandbox} allow-downloads` : sandbox);
    created.setAttribute("referrerpolicy", "no-referrer");
    created.setAttribute("loading", "lazy");
    frameListeners = {
      load: () => { if (frame === created) handleFrameLoad(); },
      error: () => { if (frame === created) handleFrameError(); }
    };
    created.addEventListener("load", frameListeners.load);
    created.addEventListener("error", frameListeners.error);
    return created;
  }

  function syncViewer() {
    if (disposed) return;
    if (!state.enabled || !state.target || !state.accessAvailable) {
      removeFrame();
      return;
    }
    if (frame) {
      if (frame.getAttribute("src") !== viewerUrl()) {
        if(state.target.embedUrl){state.needsResume=true;return;}
        frame.setAttribute("src", viewerUrl());
      }
      frame.setAttribute("title", label("mmc.frameTitle"));
      return;
    }
    if(state.target.embedUrl&&state.needsResume)return;
    frame = createFrame();
    state.pageLoad = "loading";
    viewer.append(frame);
  }

  function statusKey() {
    if (!state.target) return "mmc.unconfigured";
    if (!state.accessAvailable) return "mmc.accessEnded";
    if (!state.enabled) return "mmc.off";
    if(state.target.embedUrl){
      if(state.needsResume)return 'mmc.resumeReady';
      const key={'connecting':'mmc.remoteConnecting','connected':'mmc.remoteConnected','disconnected':'mmc.remoteDisconnected','auth-required':'mmc.sharedAuthRequired','permission-denied':'mmc.permissionDenied','ticket-error':'mmc.ticketError','new-session-required':'mmc.newSessionRequired'}[state.remoteStatus];
      if(key)return key;
    }
    if (state.pageLoad === "loading") return "mmc.loading";
    if (state.pageLoad === "error") return "mmc.pageError";
    if (state.pageLoad === "loaded") return "mmc.pageLoaded";
    return "mmc.ready";
  }

  function render() {
    if (disposed) return;
    root.setAttribute("data-mmc-enabled", state.enabled ? "true" : "false");
    root.setAttribute("data-mmc-page", state.pageLoad);
    root.setAttribute("data-mmc-fullscreen", state.fullscreen ? "true" : "false");
    root.classList.toggle("enabled", state.enabled);
    root.classList.toggle("fullscreen", state.fullscreen);
    toggle.textContent = label(state.enabled ? "mmc.off" : "mmc.on");
    toggle.setAttribute("aria-pressed", state.enabled ? "true" : "false");
    toggle.setAttribute("aria-label", label("mmc.toggleLabel"));
    const toggleDisabled = !state.target || (!state.accessAvailable && !state.enabled);
    toggle.disabled = toggleDisabled;
    toggle.setAttribute("aria-disabled", toggleDisabled ? "true" : "false");
    fullscreenButton.textContent = label("mmc.fullscreen");
    fullscreenButton.setAttribute("aria-label", label("mmc.fullscreen"));
    const fullscreenDisabled = !state.enabled || !state.target || !state.accessAvailable;
    fullscreenButton.disabled = fullscreenDisabled;
    fullscreenButton.setAttribute("aria-disabled", fullscreenDisabled ? "true" : "false");
    fullscreenButton.setAttribute("aria-pressed", state.fullscreen ? "true" : "false");
    openLink.textContent = label("mmc.open");
    openLink.setAttribute("aria-label", label("mmc.openLabel"));
    openLink.hidden = !state.target;
    if (state.target) openLink.setAttribute("href", state.target.url);
    else openLink.removeAttribute("href");
    loginLink.hidden=!state.target?.embedUrl;loginLink.textContent=label('mmc.login');loginLink.setAttribute('aria-label',label('mmc.loginLabel'));
    if(state.target?.embedUrl)loginLink.setAttribute('href',parentOrigin()+'/');else loginLink.removeAttribute('href');
    reconnectButton.textContent = label("mmc.reconnect");
    reconnectButton.setAttribute("aria-label", label("mmc.reconnectLabel"));
    reconnectButton.disabled = !state.enabled || !state.target || !state.accessAvailable;
    status.textContent = label(statusKey());
    if (frame) frame.setAttribute("title", label("mmc.frameTitle"));
  }

  function getState() {
    return {
      enabled: state.enabled,
      fullscreen: state.fullscreen,
      pageLoad: state.pageLoad,
      accessAvailable: state.accessAvailable,
      configured: Boolean(state.target),
      target: state.target ? { label: state.target.label, url: state.target.url } : null,
      viewer: Boolean(frame),
      ...(state.target?.embedUrl?{remoteStatus:state.remoteStatus,authMode:'shared'}:{})
    };
  }

  // Initial assignment never connects. Shared viewers removed or retargeted
  // while enabled require fresh consent before a replacement is created.
  function setTarget(value) {
    if (disposed) return false;
    if (value === null || value === undefined) {
      if (state.enabled && state.target?.embedUrl) state.needsResume = true;
      state.target = null;
      removeFrame();
      state.pageLoad = "idle";
      render();
      return true;
    }
    if (typeof value !== "object" || Array.isArray(value)) return false;
    const url = typeof value.url === "string" ? value.url.trim() : "";
    if (!isValidMmcTargetUrl(url)) {
      feedback("error", "mmc.invalidTarget");
      return false;
    }
    const text = typeof value.label === "string" ? value.label.trim() : "";
    let embedUrl;
    if(value.embedUrl!==undefined){
      if(!isValidMmcTargetUrl(value.embedUrl)){feedback('error','mmc.invalidTarget');return false;}
      const embedded=new URL(value.embedUrl);
      if(embedded.origin!==parentOrigin()||embedded.pathname!=='/_remote/'){feedback('error','mmc.invalidTarget');return false;}
      embedUrl=embedded.href;
    }
    const same=state.target?.url===url&&state.target?.embedUrl===embedUrl;
    state.target = { label: text || new URL(url).hostname, url, ...(embedUrl?{embedUrl}:{}) };
    if (state.enabled&&!same) {
      state.pageLoad = state.accessAvailable?"loading":"idle";
      syncViewer();
    }
    render();
    return true;
  }

  function setEnabled(next) {
    if (disposed) return getState();
    const value = next === true;
    if (value && !state.target) {
      feedback("warning", "mmc.unconfigured");
      render();
      return getState();
    }
    if (value === state.enabled) {
      render();
      return getState();
    }
    if(value&&!consent()){render();return getState();}
    state.enabled = value;
    if (value) {
      connectIntentPending = Boolean(state.target?.embedUrl);
      state.needsResume=false;state.remoteStatus=null;
      state.pageLoad = "loading";
      syncViewer();
    } else {
      // Off unloads the local viewer only; no remote service is ever stopped.
      state.needsResume=false;state.remoteStatus=null;
      state.pageLoad = "idle";
      removeFrame();
    }
    render();
    notifyEnabled();
    return getState();
  }

  function setAccessAvailable(next) {
    if (disposed) return getState();
    const value = next === true;
    if (value === state.accessAvailable) {
      render();
      return getState();
    }
    state.accessAvailable = value;
    if (!value) {
      // Auth revocation stops the frame but keeps the user's chosen target and
      // enabled intent until they turn MMC off themselves.
      removeFrame();
      state.pageLoad = "idle";
      if(state.target?.embedUrl){state.needsResume=true;state.remoteStatus='auth-required';}
    } else if (state.enabled) {
      state.pageLoad = "loading";
      if(!state.target?.embedUrl)syncViewer();
    }
    render();
    return getState();
  }

  function reconnect() {
    if (disposed || !state.enabled || !state.target || !state.accessAvailable) return getState();
    if(!consent())return getState();
    // User intent replaces only this browsing context. No auth state, remote
    // service, surrounding chat or independent viewer is changed or replayed.
    removeFrame();
    connectIntentPending = Boolean(state.target?.embedUrl);
    state.needsResume=false;state.remoteStatus=null;
    state.pageLoad = "loading";
    syncViewer();
    render();
    return getState();
  }

  // Fullscreen applies to the dock container only. A rejection is reported and
  // leaves enabled/pageLoad/access untouched.
  async function toggleFullscreen() {
    if (disposed) return getState();
    const active = document.fullscreenElement || document.webkitFullscreenElement || null;
    try {
      if (active && active === container) {
        if (typeof document.exitFullscreen === "function") await document.exitFullscreen();
        else if (typeof document.webkitExitFullscreen === "function") document.webkitExitFullscreen();
      } else {
        const request = container?.requestFullscreen || container?.webkitRequestFullscreen;
        if (typeof request !== "function") {
          feedback("warning", "mmc.fullscreenError");
          return getState();
        }
        try {
          await request.call(container, { navigationUI: "hide" });
        } catch (error) {
          if (error instanceof TypeError) await request.call(container);
          else throw error;
        }
      }
      syncFullscreenFromDocument();
    } catch {
      feedback("error", "mmc.fullscreenError");
    }
    return getState();
  }

  function refreshLabels() {
    if (disposed) return getState();
    title.textContent = label("mmc.title");
    render();
    return getState();
  }

  function dispose() {
    if (disposed) return;
    removeFrame();
    document.removeEventListener("fullscreenchange", syncFullscreenFromDocument);
    document.removeEventListener("webkitfullscreenchange", syncFullscreenFromDocument);
    document.removeEventListener("fullscreenerror", handleFullscreenError);
    viewWindow?.removeEventListener?.('message',handleRemoteMessage);
    disposed = true;
    try {
      root.replaceChildren();
    } catch {
      // Detached hosts may not allow child removal.
    }
    root.remove();
  }

  toggle.addEventListener("click", () => {
    if (disposed) return;
    setEnabled(!state.enabled);
  });
  fullscreenButton.addEventListener("click", () => {
    if (disposed) return;
    toggleFullscreen();
  });
  reconnectButton.addEventListener("click", reconnect);
  function handleRemoteMessage(event){
    if(disposed||!state.enabled||!state.accessAvailable||!state.target?.embedUrl||!frame||frame.getAttribute('src')!==state.target.embedUrl||event.origin!==parentOrigin())return;
    try{
      if(event.source!==frame.contentWindow)return;
      const data=event.data;
      if(!data||typeof data!=='object'||Array.isArray(data)||data.version!==1||!Number.isSafeInteger(data.generation)||data.generation<1)return;
      if(remoteGeneration!==null&&remoteGeneration!==data.generation)return;
      if(data.type==='codex-webui:remote-ready'&&Object.keys(data).sort().join(',')==='generation,type,version'){
        if(!connectIntentPending)return;
        remoteGeneration=data.generation;connectIntentPending=false;
        frame.contentWindow.postMessage({type:'codex-webui:remote-connect',version:1,generation:remoteGeneration},parentOrigin());
        return;
      }
      if(Object.keys(data).sort().join(',')!=='generation,status,type,version'||data.type!=='codex-webui:remote-state'||!remoteStatuses.has(data.status))return;
      remoteGeneration=data.generation;state.remoteStatus=data.status;render();
    }catch{/* No cross-origin document reads or untrusted message details. */}
  }
  viewWindow?.addEventListener?.('message',handleRemoteMessage);

  render();

  return {
    setTarget,
    setEnabled,
    setAccessAvailable,
    toggleFullscreen,
    getState,
    refreshLabels,
    dispose
  };
}
