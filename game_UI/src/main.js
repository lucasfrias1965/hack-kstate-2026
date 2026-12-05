import { basicSetup, EditorView } from "codemirror";
import { python } from "@codemirror/lang-python";
import { invoke } from "@tauri-apps/api/core";

const MAX_MANA = 20;
const STORAGE_KEY = "grimoire_scripts";
const TITLE_KEY = "grimoire_title";

// 1. Starter spell scripts for hotkeys I, J, K, L
const defaultScripts = {
  i: `# Hotkey [I] - Persistent Frost Bolt
name "Evergreen Spear"
element "frost"
projectile range=6 damage=10 persistent=true
apply "freeze" duration=2
`,
  j: `# Hotkey [J] - Ranged Attack
name "Candy Cane Lance"
element "peppermint"
projectile range=5 damage=12 persistent=true
`,
  k: `# Hotkey [K] - Heavy AoE
name "Starlight Nova"
element "starlight"
aoe radius=3 damage=16
apply "burn" duration=2
`,
  l: `# Hotkey [L] - Craft your own spell!
`,
};

function loadScripts() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
    return saved ? { ...defaultScripts, ...saved } : { ...defaultScripts };
  } catch {
    return { ...defaultScripts };
  }
}

const scripts = loadScripts();
let activeKey = "i";
let compiledSlots = {};
let syncTimeout;

// Line-by-line mana estimator matching Rust's parse_spell
function estimateManaCost(scriptText) {
  let rawMana = 0;
  let hasEffects = false;

  for (const rawLine of scriptText.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    const [cmd, ...rest] = line.split(/\s+/);
    const args = rest.join(" ");

    if (cmd === "projectile") {
      hasEffects = true;
      const dmgMatch = args.match(/\bdamage=(\d+)/);
      const damage = dmgMatch ? Number(dmgMatch[1]) : 8;
      const persistent = /\bpersistent=true\b/i.test(args);
      rawMana += Math.ceil(damage / 4) + (persistent ? 1 : 0);
    } else if (cmd === "aoe") {
      hasEffects = true;
      const dmgMatch = args.match(/\bdamage=(\d+)/);
      const damage = dmgMatch ? Number(dmgMatch[1]) : 10;
      rawMana += Math.ceil(damage / 4) + 2;
    } else if (cmd === "apply") {
      hasEffects = true;
      rawMana += 1;
    }
  }

  return hasEffects ? Math.max(1, rawMana) : 0;
}

// Cache DOM elements
const statusBar = document.getElementById("statusBar");
const manaMeter = document.getElementById("manaMeter");
const manaLiquid = document.getElementById("manaLiquid");
const manaLabel = document.getElementById("manaLabel");
const syncBtn = document.getElementById("syncBtn");
const themeBtn = document.getElementById("themeBtn");
const resetBtn = document.getElementById("resetBtn");
const grimoireTitle = document.getElementById("grimoireTitle");
const editTitleBtn = document.getElementById("editTitleBtn");
const editorPane = document.querySelector(".editor-pane");
const tabs = document.querySelectorAll(".tab");
const tabContainer = tabs[0]?.parentElement;

function updateManaBar() {
  const backendCost = compiledSlots[activeKey]?.mana_cost;
  const cost = backendCost ?? estimateManaCost(scripts[activeKey]);
  const pct = Math.min(100, (cost / MAX_MANA) * 100);

  manaLiquid.style.width = `${pct}%`;
  manaLabel.textContent = `Mana: ${cost} / ${MAX_MANA}`;
  manaMeter.classList.toggle("over-limit", cost > MAX_MANA);
}

const saveCurrent = () => {
  scripts[activeKey] = editorView.state.doc.toString();
  localStorage.setItem(STORAGE_KEY, JSON.stringify(scripts));
};

function scheduleSync() {
  clearTimeout(syncTimeout);
  statusBar.classList.remove("error");
  statusBar.textContent = "Inscribing changes...";
  syncTimeout = setTimeout(syncSpells, 500);
}

// 2. Mount CodeMirror 6 inside #editor
const editorView = new EditorView({
  doc: scripts[activeKey],
  extensions: [
    basicSetup,
    python(),
    EditorView.updateListener.of((update) => {
      if (!update.docChanged) return;
      const isUserAction = update.transactions.some(
        (tr) =>
          tr.isUserEvent("input") ||
          tr.isUserEvent("delete") ||
          tr.isUserEvent("undo") ||
          tr.isUserEvent("redo")
      );
      if (isUserAction) {
        saveCurrent();
        delete compiledSlots[activeKey];
        updateManaBar();
        scheduleSync();
      }
    }),
  ],
  parent: document.getElementById("editor"),
});

// 3. Switch between I, J, K, L pages
tabContainer?.addEventListener("click", (e) => {
  const tab = e.target.closest(".tab");
  if (!tab || tab.dataset.key === activeKey) return;

  saveCurrent();
  activeKey = tab.dataset.key;
  tabs.forEach((t) => t.classList.toggle("active", t === tab));

  if (editorPane) {
    editorPane.dataset.page = activeKey;
    editorPane.classList.remove("page-turning");
    void editorPane.offsetWidth;
    editorPane.classList.add("page-turning");
  }

  editorView.dispatch({
    changes: {
      from: 0,
      to: editorView.state.doc.length,
      insert: scripts[activeKey],
    },
  });
  updateManaBar();
});

// 4. Etch & Sync all 4 spells -> Rust lib.rs -> Python 3D game
async function syncSpells() {
  clearTimeout(syncTimeout);
  saveCurrent();

  const cost = estimateManaCost(scripts[activeKey]);
  if (cost > MAX_MANA) {
    statusBar.classList.add("error");
    statusBar.textContent = `Mana Overflow: Spell requires ${cost} mana (Max ${MAX_MANA}). Reduce damage or modifiers.`;
    return;
  }

  statusBar.classList.remove("error");
  statusBar.textContent = "Etching spells into Grimoire...";

  try {
    compiledSlots = await invoke("sync_spells", { scripts });
    updateManaBar();
    statusBar.textContent = "Etched to Python 3D game! Press I, J, K, or L in-game to cast.";
  } catch (err) {
    statusBar.classList.add("error");
    statusBar.textContent = `Inscription Error: ${err}`;
  }
}

syncBtn.addEventListener("click", syncSpells);

// 5. Renameable Grimoire Title (only via pencil button; Enter saves, Escape cancels)
const savedTitle = localStorage.getItem(TITLE_KEY);
if (savedTitle) grimoireTitle.textContent = savedTitle;

let previousTitle = grimoireTitle.textContent;

function finishTitleEdit() {
  grimoireTitle.contentEditable = "false";
  const cleanTitle = grimoireTitle.textContent.trim() || "Wizard's Grimoire";
  grimoireTitle.textContent = cleanTitle;
  localStorage.setItem(TITLE_KEY, cleanTitle);
}

editTitleBtn?.addEventListener("click", () => {
  previousTitle = grimoireTitle.textContent;
  grimoireTitle.contentEditable = "true";
  grimoireTitle.focus();

  const range = document.createRange();
  range.selectNodeContents(grimoireTitle);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
});

grimoireTitle.addEventListener("blur", finishTitleEdit);

grimoireTitle.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    grimoireTitle.blur();
  } else if (e.key === "Escape") {
    e.preventDefault();
    grimoireTitle.textContent = previousTitle;
    grimoireTitle.blur();
  }
});

// 6. Settings & Theme Persistence
function applyTheme(theme) {
  const isBooklet = theme === "booklet";
  document.body.dataset.theme = isBooklet ? "booklet" : "ide";
  themeBtn.textContent = isBooklet ? "Switch to Soft IDE" : "Switch to Wizard's Grimoire";
  localStorage.setItem("grimoire_theme", document.body.dataset.theme);
}

applyTheme(localStorage.getItem("grimoire_theme") || "booklet");

themeBtn.addEventListener("click", () => {
  const nextTheme = document.body.dataset.theme === "booklet" ? "ide" : "booklet";
  applyTheme(nextTheme);
});

resetBtn?.addEventListener("click", () => {
  localStorage.removeItem(STORAGE_KEY);
  Object.assign(scripts, defaultScripts);
  compiledSlots = {};
  editorView.dispatch({
    changes: { from: 0, to: editorView.state.doc.length, insert: scripts[activeKey] },
  });
  updateManaBar();
  syncSpells();
  document.getElementById("settingsModal").classList.add("hidden");
});

// 7. Bottom-Right Info & Settings Modals
const infoModal = document.getElementById("infoModal");
const settingsModal = document.getElementById("settingsModal");

document.getElementById("infoBtn").addEventListener("click", () => {
  infoModal.classList.remove("hidden");
});

document.getElementById("settingsBtn").addEventListener("click", () => {
  settingsModal.classList.remove("hidden");
});

document.querySelectorAll(".close-modal").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.getElementById(btn.dataset.close)?.classList.add("hidden");
  });
});

[infoModal, settingsModal].forEach((modal) => {
  modal.addEventListener("click", (e) => {
    if (e.target === modal) modal.classList.add("hidden");
  });
});

// Initial render & startup sync
updateManaBar();
syncSpells();