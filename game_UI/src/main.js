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
  workspace: $("workspace"),
  bookCover: $("bookCover"),
  coverPlate: $("coverPlate"),
  fadeCurtain: $("fadeCurtain"),
  editorPane: document.querySelector(".editor-pane"),
  tabs: document.querySelectorAll(".tab"),
};

// --- PROCEDURAL CANDLE & PARCHMENT AUDIO ENGINE (VISUAL-SYNCED) ---
class CandleAudio {
  constructor() {
    this.ctx = null;
    this.master = null;
    this.enabled = localStorage.getItem(KEYS.sound) === "on";
    this._lastQuill = 0;
    this._gustBusy = false;
  }

  setFlamePose({ x = 0, y = 0, skew = 0, rot = 0, opacity = 0.93, ms = 180 } = {}) {
    const root = document.documentElement.style;
    root.setProperty("--flame-transition", `${ms}ms ease-out`);
    root.setProperty("--flame-x", `${x}px`);
    root.setProperty("--flame-y", `${y}px`);
    root.setProperty("--flame-skew", `${skew}deg`);
    root.setProperty("--flame-rot", `${rot}deg`);
    root.setProperty("--flame-opacity", `${opacity}`);
    root.setProperty("--shadow-x", `${(10 - x * 0.35).toFixed(1)}px`);
    root.setProperty("--shadow-y", `${(14 + y * 0.45).toFixed(1)}px`);
  }

  init() {
    if (this.ctx) return;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    this.ctx = new AudioCtx();

    this.master = this.ctx.createGain();
    this.master.gain.value = 0.0;
    this.master.connect(this.ctx.destination);

    // Very soft low warm-air hum
    const bufferSize = this.ctx.sampleRate * 2;
    const buffer = this.ctx.createBuffer(1, bufferSize, this.ctx.sampleRate);
    const data = buffer.getChannelData(0);
    let last = 0;
    for (let i = 0; i < bufferSize; i++) {
      const white = Math.random() * 2 - 1;
      data[i] = ((last + 0.04 * white) / 1.04) * 1.4;
      last = data[i] / 1.4;
    }

    const air = this.ctx.createBufferSource();
    air.buffer = buffer;
    air.loop = true;

    const filter = this.ctx.createBiquadFilter();
    filter.type = "bandpass";
    filter.frequency.value = 190;
    filter.Q.value = 1.0;

    const airGain = this.ctx.createGain();
    airGain.gain.value = 0.009;

    air.connect(filter).connect(airGain).connect(this.master);
    air.start();
  }

  // Quiet, warm wood-log pop & ember snap
  triggerCrackle() {
    if (document.body.dataset.theme !== "booklet") return;

    if (!this._gustBusy) {
      const dir = Math.random() < 0.5 ? -1 : 1;
      this.setFlamePose({
        x: dir * (4 + Math.random() * 4),
        y: 2 + Math.random() * 2,
        skew: dir * (1.1 + Math.random() * 0.8),
        rot: dir * 0.25,
        opacity: 0.84 + Math.random() * 0.05,
        ms: 90,
      });
      setTimeout(() => {
        if (!this._gustBusy) this.setFlamePose({ ms: 220 });
      }, 110);
    }

    if (!this.ctx || !this.enabled) return;
    const now = this.ctx.currentTime;

    const pops = 1 + Math.floor(Math.random() * 2);
    for (let p = 0; p < pops; p++) {
      const t = now + p * (0.018 + Math.random() * 0.025);
      const len = Math.floor(this.ctx.sampleRate * (0.012 + Math.random() * 0.014));
      const buf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
      const ch = buf.getChannelData(0);
      for (let i = 0; i < len; i++) {
        ch[i] = (Math.random() * 2 - 1) * Math.exp(-i / (len * 0.22));
      }

      const src = this.ctx.createBufferSource();
      src.buffer = buf;

      const bp = this.ctx.createBiquadFilter();
      bp.type = "bandpass";
      bp.frequency.value = 950 + Math.random() * 550;
      bp.Q.value = 2.6;

      const g = this.ctx.createGain();
      const peak = (0.018 + Math.random() * 0.018) * (p === 0 ? 1 : 0.65);
      g.gain.setValueAtTime(peak, t);
      g.gain.exponentialRampToValueAtTime(0.0005, t + 0.028);

      src.connect(bp).connect(g).connect(this.master);
      src.start(t);
    }
  }

  // Soft, low distant draft breeze
  triggerFlutter() {
    if (document.body.dataset.theme !== "booklet") return;

    this._gustBusy = true;
    const dur = 0.85 + Math.random() * 0.45;
    const stepMs = (dur * 1000) / 4;

    this.setFlamePose({ x: -34, y: 10, skew: -6.5, rot: -1.6, opacity: 0.7, ms: stepMs });
    setTimeout(() => {
      this.setFlamePose({ x: 26, y: -8, skew: 5.2, rot: 1.3, opacity: 0.99, ms: stepMs });
    }, stepMs);
    setTimeout(() => {
      this.setFlamePose({ x: -18, y: 6, skew: -3.8, rot: -0.9, opacity: 0.74, ms: stepMs });
    }, stepMs * 2);
    setTimeout(() => {
      this.setFlamePose({ ms: stepMs * 1.4 });
      this._gustBusy = false;
    }, stepMs * 3);

    if (!this.ctx || !this.enabled) return;
    const now = this.ctx.currentTime;
    const len = Math.floor(this.ctx.sampleRate * dur);
    const buf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
    const ch = buf.getChannelData(0);

    let last = 0;
    for (let i = 0; i < len; i++) {
      const white = Math.random() * 2 - 1;
      ch[i] = (last + 0.06 * white) / 1.06;
      last = ch[i];
    }

    const src = this.ctx.createBufferSource();
    src.buffer = buf;

    const bp = this.ctx.createBiquadFilter();
    bp.type = "bandpass";
    bp.frequency.setValueAtTime(130, now);
    bp.frequency.linearRampToValueAtTime(240, now + dur * 0.45);
    bp.frequency.linearRampToValueAtTime(120, now + dur);
    bp.Q.value = 1.4;

    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.0005, now);
    g.gain.linearRampToValueAtTime(0.022, now + dur * 0.4);
    g.gain.exponentialRampToValueAtTime(0.0005, now + dur);

    src.connect(bp).connect(g).connect(this.master);
    src.start(now);
  }

  triggerPageTurn() {
    if (document.body.dataset.theme !== "booklet") return;

    this.setFlamePose({ x: 22, y: 5, skew: 4.5, rot: 1.0, opacity: 0.78, ms: 120 });
    setTimeout(() => this.setFlamePose({ x: -10, y: -2, skew: -2.0, rot: -0.4, opacity: 0.96, ms: 150 }), 130);
    setTimeout(() => this.setFlamePose({ ms: 260 }), 290);

    if (!this.enabled) return;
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

  // Ominous deep rune-scratch + eerie minor-second low drone
  triggerEtch() {
    if (!this.enabled || document.body.dataset.theme !== "booklet") return;
    this.init();
    if (this.ctx.state === "suspended") this.ctx.resume();

    const now = this.ctx.currentTime;
    const dur = 0.58;

    // 1. Gritty, ragged blade/nib carving across stone/parchment
    const len = Math.floor(this.ctx.sampleRate * dur);
    const buf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < len; i++) {
      const t = i / len;
      const rasp = 0.45 + 0.55 * Math.sin(t * Math.PI * 26) * Math.cos(t * Math.PI * 7);
      const env = Math.sin(t * Math.PI);
      ch[i] = (Math.random() * 2 - 1) * rasp * env;
    }

    const scrape = this.ctx.createBufferSource();
    scrape.buffer = buf;

    const bp = this.ctx.createBiquadFilter();
    bp.type = "bandpass";
    bp.frequency.setValueAtTime(1150, now);
    bp.frequency.exponentialRampToValueAtTime(2900, now + dur * 0.42);
    bp.frequency.exponentialRampToValueAtTime(820, now + dur);
    bp.Q.value = 4.6;

    const scrapeGain = this.ctx.createGain();
    scrapeGain.gain.setValueAtTime(0.001, now);
    scrapeGain.gain.linearRampToValueAtTime(0.14, now + 0.07);
    scrapeGain.gain.exponentialRampToValueAtTime(0.0008, now + dur);

    scrape.connect(bp).connect(scrapeGain).connect(this.master);
    scrape.start(now);

    // 2. Ominous low minor-second swell (D2 + Eb2)
    [73.42, 77.78].forEach((freq) => {
      const osc = this.ctx.createOscillator();
      osc.type = "triangle";
      osc.frequency.setValueAtTime(freq, now);
      osc.frequency.exponentialRampToValueAtTime(freq * 0.88, now + dur + 0.25);

      const lp = this.ctx.createBiquadFilter();
      lp.type = "lowpass";
      lp.frequency.setValueAtTime(240, now);

      const g = this.ctx.createGain();
      g.gain.setValueAtTime(0.0005, now);
      g.gain.linearRampToValueAtTime(0.075, now + 0.16);
      g.gain.exponentialRampToValueAtTime(0.0005, now + dur + 0.28);

      osc.connect(lp).connect(g).connect(this.master);
      osc.start(now);
      osc.stop(now + dur + 0.3);
    });
  }

  // Book half-fold onto dark wood table + single clean oak slam + fade to black
  triggerBookFoldAndFade() {
    if (els.coverPlate) {
      els.coverPlate.textContent = "Winter Nightmare";
    }

    if (els.workspace) {
      els.workspace.classList.remove("book-folding");
      void els.workspace.offsetWidth;
      els.workspace.classList.add("book-folding");
    }

    if (els.fadeCurtain) {
      els.fadeCurtain.classList.remove("active");
      void els.fadeCurtain.offsetWidth;
      els.fadeCurtain.classList.add("active");
    }

    setTimeout(() => {
      els.workspace?.classList.remove("book-folding");
      els.fadeCurtain?.classList.remove("active");
    }, 3850);

    if (!this.enabled || document.body.dataset.theme !== "booklet") return;
    this.init();
    if (this.ctx.state === "suspended") this.ctx.resume();

    const now = this.ctx.currentTime;

    // 1. Air displacement whoosh as front cover swings across (0.45s - 1.04s)
    const sweepStart = now + 0.45;
    const sweepDur = 0.59;
    const sweepLen = Math.floor(this.ctx.sampleRate * sweepDur);
    const sweepBuf = this.ctx.createBuffer(1, sweepLen, this.ctx.sampleRate);
    const sweepCh = sweepBuf.getChannelData(0);
    let last = 0;
    for (let i = 0; i < sweepLen; i++) {
      const w = Math.random() * 2 - 1;
      sweepCh[i] = (last + 0.08 * w) / 1.08;
      last = sweepCh[i];
    }

    const air = this.ctx.createBufferSource();
    air.buffer = sweepBuf;

    const airBp = this.ctx.createBiquadFilter();
    airBp.type = "bandpass";
    airBp.frequency.setValueAtTime(120, sweepStart);
    airBp.frequency.exponentialRampToValueAtTime(280, sweepStart + sweepDur);
    airBp.Q.value = 1.4;

    const airGain = this.ctx.createGain();
    airGain.gain.setValueAtTime(0.001, sweepStart);
    airGain.gain.linearRampToValueAtTime(0.08, sweepStart + sweepDur * 0.8);
    airGain.gain.exponentialRampToValueAtTime(0.001, sweepStart + sweepDur);

    air.connect(airBp).connect(airGain).connect(this.master);
    air.start(sweepStart);

    // 2. Single solid oak cover slam at 1.04s (matches 28% keyframe impact)
    const slamTime = now + 1.04;

    const thudOsc = this.ctx.createOscillator();
    thudOsc.type = "sine";
    thudOsc.frequency.setValueAtTime(112, slamTime);
    thudOsc.frequency.exponentialRampToValueAtTime(32, slamTime + 0.28);

    const thudGain = this.ctx.createGain();
    thudGain.gain.setValueAtTime(0.36, slamTime);
    thudGain.gain.exponentialRampToValueAtTime(0.0005, slamTime + 0.3);

    thudOsc.connect(thudGain).connect(this.master);
    thudOsc.start(slamTime);
    thudOsc.stop(slamTime + 0.32);

    const woodLen = Math.floor(this.ctx.sampleRate * 0.16);
    const woodBuf = this.ctx.createBuffer(1, woodLen, this.ctx.sampleRate);
    const woodCh = woodBuf.getChannelData(0);
    for (let i = 0; i < woodLen; i++) {
      woodCh[i] = (Math.random() * 2 - 1) * Math.exp(-i / (woodLen * 0.22));
    }

    const woodSrc = this.ctx.createBufferSource();
    woodSrc.buffer = woodBuf;

    const woodLp = this.ctx.createBiquadFilter();
    woodLp.type = "lowpass";
    woodLp.frequency.setValueAtTime(480, slamTime);
    woodLp.frequency.exponentialRampToValueAtTime(130, slamTime + 0.16);

    const woodGain = this.ctx.createGain();
    woodGain.gain.setValueAtTime(0.26, slamTime);
    woodGain.gain.exponentialRampToValueAtTime(0.001, slamTime + 0.16);

    woodSrc.connect(woodLp).connect(woodGain).connect(this.master);
    woodSrc.start(slamTime);
  }

  // Visual-only golden flame flare
  triggerEtchSuccess() {
    if (document.body.dataset.theme !== "booklet") return;

    this._gustBusy = true;
    document.body.classList.remove("etch-error");
    document.body.classList.add("etch-flare");
    document.documentElement.style.setProperty("--flame-scale", "1.14");
    this.setFlamePose({ x: 18, y: -12, skew: 2.5, rot: 0.6, opacity: 1, ms: 260 });

    setTimeout(() => {
      document.body.classList.remove("etch-flare");
      document.documentElement.style.setProperty("--flame-scale", "1");
      this.setFlamePose({ ms: 550 });
      this._gustBusy = false;
    }, 650);
  }

  triggerEtchFail() {
    if (document.body.dataset.theme !== "booklet") return;

    this._gustBusy = true;
    document.body.classList.remove("etch-flare");
    document.body.classList.add("etch-error");
    document.documentElement.style.setProperty("--flame-scale", "0.9");
    this.setFlamePose({ x: -28, y: 12, skew: -6, rot: -1.4, opacity: 0.95, ms: 110 });

    setTimeout(() => {
      this.setFlamePose({ x: 20, y: 8, skew: 4.5, rot: 1.1, opacity: 0.55, ms: 120 });
    }, 120);

    setTimeout(() => {
      this.setFlamePose({ x: -14, y: 10, skew: -3.2, rot: -0.8, opacity: 0.85, ms: 140 });
    }, 250);

    setTimeout(() => {
      document.body.classList.remove("etch-error");
      document.documentElement.style.setProperty("--flame-scale", "1");
      this.setFlamePose({ ms: 420 });
      this._gustBusy = false;
    }, 520);

    if (!this.enabled) return;
    this.init();
    if (this.ctx.state === "suspended") this.ctx.resume();

    const now = this.ctx.currentTime;
    const dur = 0.52;

    [235, 249].forEach((startFreq) => {
      const osc = this.ctx.createOscillator();
      osc.type = "sawtooth";
      osc.frequency.setValueAtTime(startFreq, now);
      osc.frequency.exponentialRampToValueAtTime(64, now + dur);

      const lp = this.ctx.createBiquadFilter();
      lp.type = "lowpass";
      lp.frequency.setValueAtTime(950, now);
      lp.frequency.exponentialRampToValueAtTime(180, now + dur);

      const g = this.ctx.createGain();
      g.gain.setValueAtTime(0.055, now);
      g.gain.exponentialRampToValueAtTime(0.0001, now + dur);

      osc.connect(lp).connect(g).connect(this.master);
      osc.start(now);
      osc.stop(now + dur + 0.02);
    });

    const len = Math.floor(this.ctx.sampleRate * dur);
    const buf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < len; i++) {
      const stutter = 0.5 + 0.5 * Math.sin(i * 0.09);
      ch[i] = (Math.random() * 2 - 1) * stutter;
    }

    const noise = this.ctx.createBufferSource();
    noise.buffer = buf;

    const bp = this.ctx.createBiquadFilter();
    bp.type = "bandpass";
    bp.frequency.setValueAtTime(3400, now);
    bp.frequency.exponentialRampToValueAtTime(900, now + dur);
    bp.Q.value = 1.8;

    const nGain = this.ctx.createGain();
    nGain.gain.setValueAtTime(0.09, now);
    nGain.gain.exponentialRampToValueAtTime(0.0001, now + dur);

    noise.connect(bp).connect(nGain).connect(this.master);
    noise.start(now);
  }

  startLoop() {
    const loop = () => {
      if (document.body.dataset.theme === "booklet") {
        const roll = Math.random();
        if (roll < 0.22) {
          this.triggerFlutter();
        } else if (roll < 0.65) {
          this.triggerCrackle();
          if (Math.random() < 0.35) {
            setTimeout(() => this.triggerCrackle(), 85 + Math.random() * 110);
          }
        } else if (!this._gustBusy) {
          this.setFlamePose({
            x: (Math.random() - 0.5) * 4,
            y: (Math.random() - 0.5) * 2,
            skew: (Math.random() - 0.5) * 0.8,
            opacity: 0.92 + Math.random() * 0.04,
            ms: 900,
          });
        }
      }
      setTimeout(loop, 1100 + Math.random() * 2400);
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
candleAudio.startLoop();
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

// 3. Compile, Etch, Fold Book onto Wood Table, Fade to Black & Launch `game/main.py`
async function etchSpells() {
  saveCurrent();
  const cost = await updateManaBar();
  if (cost > MAX_MANA) {
    candleAudio.triggerEtchFail();
    setStatus(`Mana Overflow: Spell requires ${cost} mana (Max ${MAX_MANA}).`, true);
    return;
  }

  candleAudio.triggerEtch();
  setStatus("Etching spells into Grimoire...");
  try {
    setTimeout(() => candleAudio.triggerBookFoldAndFade(), 350);
    const res = await invoke("etch_and_launch", { scripts });
    compiledSlots = res.slots;
    await updateManaBar();
    candleAudio.triggerEtchSuccess();
    setStatus(
      res.game_launched
        ? `Etched to ${res.saved_to} & launched game/main.py!`
        : `Etched to ${res.saved_to} (game updated).`
    );
  } catch (err) {
    candleAudio.triggerEtchFail();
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