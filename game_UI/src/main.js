// main.js
import { basicSetup, EditorView } from "codemirror";
import { python } from "@codemirror/lang-python";
import { invoke } from "@tauri-apps/api/core";

const MAX_MANA = 20;
const STORAGE_KEY = "grimoire_scripts";
const TITLE_KEY = "grimoire_title";

// 1. Starter pseudocode spell scripts showcasing all DSL features
const defaultScripts = {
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

// Evaluate literals, variables, and +/- arithmetic
function evalExpr(expr, vars) {
  const e = expr.trim();
  if ((e.startsWith('"') && e.endsWith('"')) || (e.startsWith("'") && e.endsWith("'"))) {
    return e.slice(1, -1);
  }
  if (e.toLowerCase() === "true") return true;
  if (e.toLowerCase() === "false") return false;
  if (e.includes("+")) {
    const [a, b] = e.split("+");
    return Number(evalExpr(a, vars)) + Number(evalExpr(b, vars));
  }
  if (e.includes("-")) {
    const [a, b] = e.split("-");
    return Math.max(0, Number(evalExpr(a, vars)) - Number(evalExpr(b, vars)));
  }
  if (!Number.isNaN(Number(e))) return Number(e);
  return vars[e] ?? 0;
}

// Evaluate comparisons: ==, !=, >=, <=, >, <
function evalCond(cond, vars) {
  for (const op of ["==", "!=", ">=", "<=", ">", "<"]) {
    if (cond.includes(op)) {
      const [lhs, rhs] = cond.split(op);
      const a = evalExpr(lhs, vars);
      const b = evalExpr(rhs, vars);
      if (op === "==") return a === b;
      if (op === "!=") return a !== b;
      if (op === ">=") return Number(a) >= Number(b);
      if (op === "<=") return Number(a) <= Number(b);
      if (op === ">") return Number(a) > Number(b);
      if (op === "<") return Number(a) < Number(b);
    }
  }
  return Boolean(evalExpr(cond, vars));
}

function skipBlock(lines, start, baseIndent) {
  let i = start;
  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (trimmed && !trimmed.startsWith("#") && lines[i].search(/\S/) <= baseIndent) break;
    i++;
  }
  return i;
}

// Unroll repeat/if/else blocks and variables to match Rust's parse_spell mana cost
function estimateManaCost(scriptText) {
  const lines = scriptText.split("\n");
  const vars = { mana: 0 };
  let rawMana = 0;
  let hasEffects = false;

  function runBlock(start, baseIndent) {
    let i = start;
    while (i < lines.length) {
      const raw = lines[i];
      const trimmed = raw.trim();
      if (!trimmed || trimmed.startsWith("#")) {
        i++;
        continue;
      }

      const indent = raw.search(/\S/);
      if (indent < baseIndent) break;

      // Variable declaration: let x = ...
      if (trimmed.startsWith("let ")) {
        const [k, v] = trimmed.slice(4).split("=");
        if (k && v !== undefined && k.trim() !== "mana") {
          vars[k.trim()] = evalExpr(v, vars);
        }
        i++;
        continue;
      }

      // Loop block: repeat N:
      if (trimmed.startsWith("repeat ") && trimmed.endsWith(":")) {
        const count = Math.min(10, Number(evalExpr(trimmed.slice(7, -1), vars)) || 0);
        let nextI = i + 1;
        while (nextI < lines.length && (!lines[nextI].trim() || lines[nextI].trim().startsWith("#"))) {
          nextI++;
        }
        const childIndent = nextI < lines.length ? lines[nextI].search(/\S/) : baseIndent + 4;
        if (count === 0) {
          i = skipBlock(lines, nextI, baseIndent);
        } else {
          let endBlock = nextI;
          for (let c = 0; c < count; c++) {
            endBlock = runBlock(nextI, childIndent);
          }
          i = endBlock;
        }
        continue;
      }

      // Conditional block: if ...: / else:
      if (trimmed.startsWith("if ") && trimmed.endsWith(":")) {
        const condTrue = evalCond(trimmed.slice(3, -1), vars);
        let thenStart = i + 1;
        while (thenStart < lines.length && (!lines[thenStart].trim() || lines[thenStart].trim().startsWith("#"))) {
          thenStart++;
        }
        const childIndent = thenStart < lines.length ? lines[thenStart].search(/\S/) : baseIndent + 4;
        const afterThen = condTrue ? runBlock(thenStart, childIndent) : skipBlock(lines, thenStart, baseIndent);

        let peek = afterThen;
        while (peek < lines.length && (!lines[peek].trim() || lines[peek].trim().startsWith("#"))) peek++;

        if (peek < lines.length && lines[peek].search(/\S/) === baseIndent && lines[peek].trim() === "else:") {
          let elseStart = peek + 1;
          while (elseStart < lines.length && (!lines[elseStart].trim() || lines[elseStart].trim().startsWith("#"))) {
            elseStart++;
          }
          const elseIndent = elseStart < lines.length ? lines[elseStart].search(/\S/) : baseIndent + 4;
          i = !condTrue ? runBlock(elseStart, elseIndent) : skipBlock(lines, elseStart, baseIndent);
        } else {
          i = afterThen;
        }
        continue;
      }

      const [cmd, ...rest] = trimmed.split(/\s+/);
      const args = rest.join(" ");

      // Variable reassignment: x = x + 4
      if (!["projectile", "aoe", "apply", "name", "element"].includes(cmd) && trimmed.includes("=")) {
        const [k, v] = trimmed.split("=");
        if (v !== undefined && k.trim() !== "mana") {
          vars[k.trim()] = evalExpr(v, vars);
        }
        i++;
        continue;
      }

      if (cmd === "projectile") {
        hasEffects = true;
        const dmgTok = args.match(/\bdamage=([^\s]+)/);
        const persTok = args.match(/\bpersistent=([^\s]+)/);
        const damage = dmgTok ? Number(evalExpr(dmgTok[1], vars)) : 8;
        const persistent = persTok ? Boolean(evalExpr(persTok[1], vars)) : false;
        rawMana += Math.ceil(damage / 4) + (persistent ? 1 : 0);
        vars.mana = rawMana;
      } else if (cmd === "aoe") {
        hasEffects = true;
        const dmgTok = args.match(/\bdamage=([^\s]+)/);
        const damage = dmgTok ? Number(evalExpr(dmgTok[1], vars)) : 10;
        rawMana += Math.ceil(damage / 4) + 2;
        vars.mana = rawMana;
      } else if (cmd === "apply") {
        hasEffects = true;
        rawMana += 1;
        vars.mana = rawMana;
      }
      i++;
    }
    return i;
  }

  runBlock(0, 0);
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
const exportBtn = document.getElementById("exportBtn");
const importBtn = document.getElementById("importBtn");
const importFileInput = document.getElementById("importFileInput");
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

// 6. Settings, Theme Persistence, and JSON Import/Export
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

exportBtn?.addEventListener("click", () => {
  saveCurrent();
  const payload = {
    title: grimoireTitle.textContent.trim() || "Wizard's Grimoire",
    scripts,
  };

  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const slug = payload.title.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "grimoire";

  const a = document.createElement("a");
  a.href = url;
  a.download = `${slug}-spells.json`;
  a.click();
  URL.revokeObjectURL(url);
});

importBtn?.addEventListener("click", () => {
  importFileInput.value = "";
  importFileInput.click();
});

importFileInput?.addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;

  try {
    const data = JSON.parse(await file.text());
    const importedScripts = data.scripts ?? data;

    if (!importedScripts || typeof importedScripts !== "object") {
      throw new Error("Invalid spellbook JSON format.");
    }

    for (const key of ["i", "j", "k", "l"]) {
      if (typeof importedScripts[key] === "string") {
        scripts[key] = importedScripts[key];
      }
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(scripts));

    if (typeof data.title === "string" && data.title.trim()) {
      const cleanTitle = data.title.trim();
      grimoireTitle.textContent = cleanTitle;
      localStorage.setItem(TITLE_KEY, cleanTitle);
    }

    compiledSlots = {};
    editorView.dispatch({
      changes: { from: 0, to: editorView.state.doc.length, insert: scripts[activeKey] },
    });
    updateManaBar();
    await syncSpells();
    settingsModal.classList.add("hidden");
  } catch (err) {
    statusBar.classList.add("error");
    statusBar.textContent = `Import Error: ${err.message}`;
    settingsModal.classList.add("hidden");
  }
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