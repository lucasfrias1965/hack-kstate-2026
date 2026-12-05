import { basicSetup, EditorView } from "codemirror";
import { python } from "@codemirror/lang-python";
import { invoke } from "@tauri-apps/api/core";

// 1. Starter spell scripts for hotkeys I, J, K, L
const scripts = {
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

let activeKey = "i";
let compiledSlots = {};

// 2. Mount CodeMirror 6 inside #editor
const editorView = new EditorView({
  doc: scripts[activeKey],
  extensions: [basicSetup, python()],
  parent: document.getElementById("editor"),
});

// Cache DOM elements
const statusBar = document.getElementById("statusBar");
const manaBadge = document.getElementById("manaBadge");
const syncBtn = document.getElementById("syncBtn");
const themeBtn = document.getElementById("themeBtn");
const tabs = document.querySelectorAll(".tab");
const tabContainer = tabs[0]?.parentElement;

const saveCurrent = () => {
  scripts[activeKey] = editorView.state.doc.toString();
};

function updateManaBadge() {
  const slot = compiledSlots[activeKey];
  manaBadge.textContent = slot ? `Mana: ${slot.mana_cost}` : "Mana: --";
}

// 3. Switch between I, J, K, L tabs via event delegation
tabContainer?.addEventListener("click", (e) => {
  const tab = e.target.closest(".tab");
  if (!tab) return;

  saveCurrent();
  activeKey = tab.dataset.key;
  tabs.forEach((t) => t.classList.toggle("active", t === tab));

  editorView.dispatch({
    changes: {
      from: 0,
      to: editorView.state.doc.length,
      insert: scripts[activeKey],
    },
  });
  updateManaBadge();
});

// 4. Compile & Sync all 4 spells -> Rust lib.rs -> Python 3D game
syncBtn.addEventListener("click", async () => {
  saveCurrent();
  statusBar.classList.remove("error");
  statusBar.textContent = "Compiling & syncing spells...";

  try {
    compiledSlots = await invoke("sync_spells", { scripts });
    updateManaBadge();
    statusBar.textContent = "Synced to Python 3D game! Press I, J, K, or L in-game to cast.";
  } catch (err) {
    statusBar.classList.add("error");
    statusBar.textContent = `Syntax Error: ${err}`;
  }
});

// 5. Toggle between Wizard's Booklet and Standard IDE themes
themeBtn.addEventListener("click", () => {
  const isBooklet = document.body.dataset.theme === "booklet";
  document.body.dataset.theme = isBooklet ? "ide" : "booklet";
  themeBtn.textContent = isBooklet ? "Switch to Wizard's Booklet" : "Switch to Standard IDE";
});

const referencePane = document.getElementById("referencePane");
const toggleRefBtn = document.getElementById("toggleRefBtn");
//refrence toggle button event listener
toggleRefBtn?.addEventListener("click", () => {
  const isCollapsed = referencePane.classList.toggle("collapsed");
  toggleRefBtn.textContent = isCollapsed ? "»" : "«";
  toggleRefBtn.setAttribute("aria-expanded", String(!isCollapsed));
  toggleRefBtn.title = isCollapsed ? "Expand Reference" : "Collapse Reference";
});