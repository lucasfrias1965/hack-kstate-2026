import { basicSetup, EditorView } from "codemirror";
import { python } from "@codemirror/lang-python";
import { invoke } from "@tauri-apps/api/core";

const MAX_MANA = 20;
const HOTKEYS = ["i", "j", "k", "l"];
const KEYS = {
  scripts: "grimoire_scripts",
  title: "grimoire_title",
  theme: "grimoire_theme",
  sound: "grimoire_sound",
};

const DEFAULT_SCRIPTS = {
  i: `# Hotkey [I] - Persistent Frost & Status
name "Evergreen Spear"
let elem = "frost"
let dmg = 10
let linger = true

element elem
projectile range=6 damage=dmg persistent=linger
apply "freeze" duration=2
`,
  j: `# Hotkey [J] - Escalating Loop Volley
name "Candy Cane Barrage"
let dmg = 4
element "peppermint"

repeat 3:
    projectile range=5 damage=dmg persistent=false
    dmg = dmg + 4
`,
  k: `# Hotkey [K] - Mana-Gated Overload (if mana > 10)
name "Starlight Nova"
let power = 16
element "starlight"

aoe radius=3 damage=power
apply "burn" duration=2

if mana > 10:
    repeat 2:
        projectile range=4 damage=4 persistent=false
else:
    apply "chill" duration=1
`,
  l: `# Hotkey [L] - Sandbox (try let, repeat, if/else, aoe, projectile, apply)
name "Winter Gale"
let shots = 2
element "frost"

repeat shots:
    projectile range=4 damage=6 persistent=true
`,
};

const $ = (id) => document.getElementById(id);

const els = {
  statusBar: $("statusBar"),
  manaMeter: $("manaMeter"),
  manaLiquid: $("manaLiquid"),
  manaLabel: $("manaLabel"),
  syncBtn: $("syncBtn"),
  themeBtn: $("themeBtn"),
  soundBtn: $("soundBtn"),
  resetBtn: $("resetBtn"),
  exportBtn: $("exportBtn"),
  importBtn: $("importBtn"),
  importFileInput: $("importFileInput"),
  grimoireTitle: $("grimoireTitle"),
  editTitleBtn: $("editTitleBtn"),
  settingsModal: $("settingsModal"),
  editorPane: document.querySelector(".editor-pane"),
  tabs: document.querySelectorAll(".tab"),
};

// --- PROCEDURAL CANDLE & PARCHMENT AUDIO ENGINE ---
class CandleAudio {
  constructor() {
    this.ctx = null;
    this.master = null;
    this.enabled = localStorage.getItem(KEYS.sound) === "on";
    this._lastQuill = 0;
  }

  init() {
    if (this.ctx) return;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    this.ctx = new AudioCtx();

    this.master = this.ctx.createGain();
    this.master.gain.value = 0.0;
    this.master.connect(this.ctx.destination);

    // Continuous low warm-air hum
    const bufferSize = this.ctx.sampleRate * 2;
    const buffer = this.ctx.createBuffer(1, bufferSize, this.ctx.sampleRate);
    const data = buffer.getChannelData(0);
    let last = 0;
    for (let i = 0; i < bufferSize; i++) {
      const white = Math.random() * 2 - 1;
      data[i] = ((last + 0.04 * white) / 1.04) * 1.8;
      last = data[i] / 1.8;
    }

    const air = this.ctx.createBufferSource();
    air.buffer = buffer;
    air.loop = true;

    const filter = this.ctx.createBiquadFilter();
    filter.type = "bandpass";
    filter.frequency.value = 260;
    filter.Q.value = 1.2;

    const airGain = this.ctx.createGain();
    airGain.gain.value = 0.035;

    air.connect(filter).connect(airGain).connect(this.master);
    air.start();

    this.scheduleEvents();
  }

  triggerCrackle() {
    if (!this.ctx || !this.enabled || document.body.dataset.theme !== "booklet") return;
    const now = this.ctx.currentTime;
    const len = Math.floor(this.ctx.sampleRate * (0.015 + Math.random() * 0.025));
    const buf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < len; i++) {
      ch[i] = (Math.random() * 2 - 1) * Math.exp(-i / (len * 0.3));
    }

    const src = this.ctx.createBufferSource();
    src.buffer = buf;

    const hp = this.ctx.createBiquadFilter();
    hp.type = "highpass";
    hp.frequency.value = 1400 + Math.random() * 1800;

    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.06 + Math.random() * 0.08, now);
    g.gain.exponentialRampToValueAtTime(0.001, now + 0.04);

    src.connect(hp).connect(g).connect(this.master);
    src.start(now);
  }

  triggerFlutter() {
    if (!this.ctx || !this.enabled || document.body.dataset.theme !== "booklet") return;
    const now = this.ctx.currentTime;
    const dur = 0.65 + Math.random() * 0.5;
    const len = Math.floor(this.ctx.sampleRate * dur);
    const buf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < len; i++) ch[i] = Math.random() * 2 - 1;

    const src = this.ctx.createBufferSource();
    src.buffer = buf;

    const bp = this.ctx.createBiquadFilter();
    bp.type = "bandpass";
    bp.frequency.setValueAtTime(180, now);
    bp.frequency.linearRampToValueAtTime(420, now + dur * 0.4);
    bp.frequency.linearRampToValueAtTime(160, now + dur);
    bp.Q.value = 2.0;

    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.001, now);
    g.gain.linearRampToValueAtTime(0.075, now + dur * 0.35);
    g.gain.exponentialRampToValueAtTime(0.001, now + dur);

    src.connect(bp).connect(g).connect(this.master);
    src.start(now);
  }

  triggerPageTurn() {
    if (!this.enabled || document.body.dataset.theme !== "booklet") return;
    this.init();
    if (this.ctx.state === "suspended") this.ctx.resume();

    const now = this.ctx.currentTime;
    const dur = 0.24;
    const len = Math.floor(this.ctx.sampleRate * dur);
    const buf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
    const ch = buf.getChannelData(0);

    for (let i = 0; i < len; i++) {
      const flutter = 0.65 + 0.35 * Math.sin((i / len) * Math.PI * 14);
      ch[i] = (Math.random() * 2 - 1) * flutter;
    }

    const src = this.ctx.createBufferSource();
    src.buffer = buf;

    const bp = this.ctx.createBiquadFilter();
    bp.type = "bandpass";
    bp.frequency.setValueAtTime(1100, now);
    bp.frequency.exponentialRampToValueAtTime(2400, now + 0.09);
    bp.frequency.exponentialRampToValueAtTime(1400, now + dur);
    bp.Q.value = 1.6;

    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.001, now);
    g.gain.linearRampToValueAtTime(0.11, now + 0.04);
    g.gain.exponentialRampToValueAtTime(0.025, now + 0.11);
    g.gain.linearRampToValueAtTime(0.085, now + 0.16);
    g.gain.exponentialRampToValueAtTime(0.001, now + dur);

    src.connect(bp).connect(g).connect(this.master);
    src.start(now);
  }

  triggerQuill() {
    if (!this.enabled || document.body.dataset.theme !== "booklet") return;
    this.init();
    if (this.ctx.state === "suspended") this.ctx.resume();

    const now = this.ctx.currentTime;
    if (now - this._lastQuill < 0.055) return;
    this._lastQuill = now;

    const dur = 0.032 + Math.random() * 0.022;
    const len = Math.floor(this.ctx.sampleRate * dur);
    const buf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
    const ch = buf.getChannelData(0);

    for (let i = 0; i < len; i++) {
      const env = Math.sin((i / len) * Math.PI);
      const grain = 0.55 + 0.45 * Math.sin(i * 0.35);
      ch[i] = (Math.random() * 2 - 1) * env * grain;
    }

    const src = this.ctx.createBufferSource();
    src.buffer = buf;

    const bp = this.ctx.createBiquadFilter();
    bp.type = "bandpass";
    const startFreq = 2600 + Math.random() * 900;
    bp.frequency.setValueAtTime(startFreq, now);
    bp.frequency.exponentialRampToValueAtTime(startFreq * 1.35, now + dur);
    bp.Q.value = 3.2;

    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.055 + Math.random() * 0.025, now);
    g.gain.exponentialRampToValueAtTime(0.001, now + dur);

    src.connect(bp).connect(g).connect(this.master);
    src.start(now);
  }

  triggerEtch() {
    if (!this.enabled || document.body.dataset.theme !== "booklet") return;
    this.init();
    if (this.ctx.state === "suspended") this.ctx.resume();

    const base = this.ctx.currentTime;
    [0, 0.095, 0.19].forEach((offset, idx) => {
      const t = base + offset;
      const pitchScale = 1 + idx * 0.14;

      const strikeDur = 0.07;
      const len = Math.floor(this.ctx.sampleRate * strikeDur);
      const buf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
      const ch = buf.getChannelData(0);
      for (let i = 0; i < len; i++) {
        ch[i] = (Math.random() * 2 - 1) * Math.exp(-i / (len * 0.22));
      }

      const noise = this.ctx.createBufferSource();
      noise.buffer = buf;

      const bp = this.ctx.createBiquadFilter();
      bp.type = "bandpass";
      bp.frequency.setValueAtTime(1900 * pitchScale, t);
      bp.frequency.exponentialRampToValueAtTime(750, t + strikeDur);
      bp.Q.value = 2.4;

      const nGain = this.ctx.createGain();
      nGain.gain.setValueAtTime(0.16, t);
      nGain.gain.exponentialRampToValueAtTime(0.001, t + strikeDur);

      noise.connect(bp).connect(nGain).connect(this.master);
      noise.start(t);

      const osc = this.ctx.createOscillator();
      osc.type = "triangle";
      osc.frequency.setValueAtTime(155 * pitchScale, t);
      osc.frequency.exponentialRampToValueAtTime(52, t + 0.09);

      const oGain = this.ctx.createGain();
      oGain.gain.setValueAtTime(0.14, t);
      oGain.gain.exponentialRampToValueAtTime(0.001, t + 0.09);

      osc.connect(oGain).connect(this.master);
      osc.start(t);
      osc.stop(t + 0.095);
    });
  }

  scheduleEvents() {
    const loop = () => {
      if (this.enabled && document.body.dataset.theme === "booklet") {
        if (Math.random() < 0.72) {
          this.triggerCrackle();
          if (Math.random() < 0.35) {
            setTimeout(() => this.triggerCrackle(), 60 + Math.random() * 110);
          }
        } else {
          this.triggerFlutter();
        }
      }
      setTimeout(loop, 900 + Math.random() * 2600);
    };
    loop();
  }

  syncState() {
    const active = this.enabled && document.body.dataset.theme === "booklet";
    if (active) {
      this.init();
      if (this.ctx.state === "suspended") this.ctx.resume();
    }
    if (this.master && this.ctx) {
      this.master.gain.setTargetAtTime(active ? 1.0 : 0.0, this.ctx.currentTime, 0.25);
    }
    if (els.soundBtn) {
      els.soundBtn.textContent = this.enabled ? "Sound: On" : "Sound: Off";
    }
  }

  toggle() {
    this.enabled = !this.enabled;
    localStorage.setItem(KEYS.sound, this.enabled ? "on" : "off");
    this.syncState();
  }
}

const candleAudio = new CandleAudio();
document.addEventListener("pointerdown", () => candleAudio.syncState(), { once: true });
els.soundBtn?.addEventListener("click", () => candleAudio.toggle());

// --- SPELL STATE & HELPERS ---
function loadScripts() {
  try {
    const saved = JSON.parse(localStorage.getItem(KEYS.scripts));
    return saved ? { ...DEFAULT_SCRIPTS, ...saved } : { ...DEFAULT_SCRIPTS };
  } catch {
    return { ...DEFAULT_SCRIPTS };
  }
}

const scripts = loadScripts();
let activeKey = "i";
let compiledSlots = {};
let lastValidMana = 0;

function setStatus(message, isError = false) {
  els.statusBar.classList.toggle("error", isError);
  els.statusBar.textContent = message;
}

function setEditorDoc(text) {
  editorView.dispatch({
    changes: { from: 0, to: editorView.state.doc.length, insert: text },
  });
}

function saveCurrent() {
  scripts[activeKey] = editorView.state.doc.toString();
  localStorage.setItem(KEYS.scripts, JSON.stringify(scripts));
}

async function updateManaBar() {
  let cost = compiledSlots[activeKey]?.mana_cost;
  if (cost === undefined) {
    try {
      cost = await invoke("preview_mana", {
        hotkey: activeKey,
        code: scripts[activeKey],
      });
      lastValidMana = cost;
    } catch {
      cost = lastValidMana;
    }
  }

  const pct = Math.min(100, (cost / MAX_MANA) * 100);
  els.manaLiquid.style.width = `${pct}%`;
  els.manaLabel.textContent = `Mana: ${cost} / ${MAX_MANA}`;
  els.manaMeter.classList.toggle("over-limit", cost > MAX_MANA);
  return cost;
}

// 1. CodeMirror Editor
const editorView = new EditorView({
  doc: scripts[activeKey],
  extensions: [
    basicSetup,
    python(),
    EditorView.updateListener.of((update) => {
      if (!update.docChanged) return;
      const isUserAction = update.transactions.some((tr) =>
        ["input", "delete", "undo", "redo"].some((ev) => tr.isUserEvent(ev))
      );
      if (isUserAction) {
        candleAudio.triggerQuill();
        saveCurrent();
        delete compiledSlots[activeKey];
        updateManaBar();
        setStatus("Unetched changes — click Etch Spells to save & update.");
      }
    }),
  ],
  parent: $("editor"),
});

// 2. Tab Switching
$("tabs")?.addEventListener("click", (e) => {
  const tab = e.target.closest(".tab");
  if (!tab || tab.dataset.key === activeKey) return;

  saveCurrent();
  activeKey = tab.dataset.key;
  els.tabs.forEach((t) => t.classList.toggle("active", t === tab));

  if (els.editorPane) {
    els.editorPane.dataset.page = activeKey;
    els.editorPane.classList.remove("page-turning");
    void els.editorPane.offsetWidth;
    els.editorPane.classList.add("page-turning");
  }

  candleAudio.triggerPageTurn();
  setEditorDoc(scripts[activeKey]);
  updateManaBar();
});

// 3. Compile, Etch & Launch
async function etchSpells() {
  saveCurrent();
  const cost = await updateManaBar();
  if (cost > MAX_MANA) {
    setStatus(`Mana Overflow: Spell requires ${cost} mana (Max ${MAX_MANA}).`, true);
    return;
  }

  candleAudio.triggerEtch();
  setStatus("Etching spells into Grimoire...");
  try {
    const res = await invoke("etch_and_launch", { scripts });
    compiledSlots = res.slots;
    await updateManaBar();
    setStatus(
      res.game_launched
        ? `Etched to ${res.saved_to} & launched game!`
        : `Etched to ${res.saved_to} (game updated).`
    );
  } catch (err) {
    setStatus(`Inscription Error: ${err}`, true);
  }
}

els.syncBtn.addEventListener("click", etchSpells);

// 4. Renameable Grimoire Title
const savedTitle = localStorage.getItem(KEYS.title);
if (savedTitle) els.grimoireTitle.textContent = savedTitle;
let previousTitle = els.grimoireTitle.textContent;

function finishTitleEdit() {
  els.grimoireTitle.contentEditable = "false";
  const cleanTitle = els.grimoireTitle.textContent.trim() || "Wizard's Grimoire";
  els.grimoireTitle.textContent = cleanTitle;
  localStorage.setItem(KEYS.title, cleanTitle);
}

els.editTitleBtn?.addEventListener("click", () => {
  previousTitle = els.grimoireTitle.textContent;
  els.grimoireTitle.contentEditable = "true";
  els.grimoireTitle.focus();

  const range = document.createRange();
  range.selectNodeContents(els.grimoireTitle);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
});

els.grimoireTitle.addEventListener("blur", finishTitleEdit);
els.grimoireTitle.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    els.grimoireTitle.blur();
  } else if (e.key === "Escape") {
    e.preventDefault();
    els.grimoireTitle.textContent = previousTitle;
    els.grimoireTitle.blur();
  }
});

// 5. Theme, Export, Import & Reset
function applyTheme(theme) {
  const isBooklet = theme === "booklet";
  document.body.dataset.theme = isBooklet ? "booklet" : "ide";
  els.themeBtn.textContent = isBooklet ? "Switch to Soft IDE" : "Switch to Wizard's Grimoire";
  localStorage.setItem(KEYS.theme, document.body.dataset.theme);
  candleAudio.syncState();
}

applyTheme(localStorage.getItem(KEYS.theme) || "booklet");
els.themeBtn.addEventListener("click", () =>
  applyTheme(document.body.dataset.theme === "booklet" ? "ide" : "booklet")
);

els.exportBtn?.addEventListener("click", () => {
  saveCurrent();
  const title = els.grimoireTitle.textContent.trim() || "Wizard's Grimoire";
  const blob = new Blob([JSON.stringify({ title, scripts }, null, 2)], {
    type: "application/json",
  });
  const url = URL.createObjectURL(blob);
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "grimoire";

  Object.assign(document.createElement("a"), {
    href: url,
    download: `${slug}-spells.json`,
  }).click();
  URL.revokeObjectURL(url);
});

els.importBtn?.addEventListener("click", () => {
  els.importFileInput.value = "";
  els.importFileInput.click();
});

els.importFileInput?.addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;

  try {
    const data = JSON.parse(await file.text());
    const importedScripts = data.scripts ?? data;
    if (!importedScripts || typeof importedScripts !== "object") {
      throw new Error("Invalid spellbook JSON format.");
    }

    for (const key of HOTKEYS) {
      if (typeof importedScripts[key] === "string") {
        scripts[key] = importedScripts[key];
      }
    }
    localStorage.setItem(KEYS.scripts, JSON.stringify(scripts));

    if (typeof data.title === "string" && data.title.trim()) {
      const cleanTitle = data.title.trim();
      els.grimoireTitle.textContent = cleanTitle;
      localStorage.setItem(KEYS.title, cleanTitle);
    }

    compiledSlots = {};
    setEditorDoc(scripts[activeKey]);
    await updateManaBar();
    setStatus("Spellbook imported — click Etch Spells to save & launch.");
  } catch (err) {
    setStatus(`Import Error: ${err.message}`, true);
  } finally {
    els.settingsModal.classList.add("hidden");
  }
});

els.resetBtn?.addEventListener("click", async () => {
  localStorage.removeItem(KEYS.scripts);
  Object.assign(scripts, DEFAULT_SCRIPTS);
  compiledSlots = {};
  setEditorDoc(scripts[activeKey]);
  await updateManaBar();
  setStatus("Starter spells restored — click Etch Spells to save & launch.");
  els.settingsModal.classList.add("hidden");
});

// 6. Delegated Modal Open / Close
document.addEventListener("click", (e) => {
  const openTarget = e.target.closest("[data-open]")?.dataset.open;
  if (openTarget) $(openTarget)?.classList.remove("hidden");

  const closeTarget = e.target.closest("[data-close]")?.dataset.close;
  if (closeTarget) $(closeTarget)?.classList.add("hidden");

  if (e.target.classList.contains("modal-backdrop")) {
    e.target.classList.add("hidden");
  }
});

updateManaBar();