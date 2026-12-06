use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::process::{Child, Command};
use std::sync::Mutex;
use tauri::State;

const MAX_MANA: u32 = 20;
const MAX_REPEAT: u32 = 10;
const HOTKEYS: [&str; 4] = ["i", "j", "k", "l"];

// --- 1. DATA STRUCTURES ---

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SpellEffect {
    Projectile { range: u32, damage: u32, persistent: bool },
    Aoe { radius: u32, damage: u32 },
    Status { effect: String, duration: u32 },
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct CompiledSpell {
    pub name: String,
    pub element: String,
    pub mana_cost: u32,
    pub effects: Vec<SpellEffect>,
}

#[derive(Debug, Serialize)]
struct EtchedSaveFile {
    slots: HashMap<String, Option<CompiledSpell>>,
}

pub struct AppState {
    game_process: Mutex<Option<Child>>,
}

// --- 2. PATHS (SHARED JSON + PYTHON ENTRYPOINT) ---

/// Resolves `hack-kstate-2026/` from `game_UI/src-tauri/`
fn project_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent() // game_UI/
        .and_then(|p| p.parent()) // hack-kstate-2026/
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

fn spell_save_path() -> PathBuf {
    project_root().join("etched_spells.json")
}

// --- 3. PSEUDOCODE COMPILER ---

#[derive(Debug, Clone)]
enum Val {
    Num(u32),
    Str(String),
    Bool(bool),
}

fn eval_expr(expr: &str, vars: &HashMap<String, Val>) -> Result<Val, String> {
    let e = expr.trim();
    if (e.starts_with('"') && e.ends_with('"')) || (e.starts_with('\'') && e.ends_with('\'')) {
        return Ok(Val::Str(e[1..e.len() - 1].to_string()));
    }
    if e.eq_ignore_ascii_case("true") {
        return Ok(Val::Bool(true));
    }
    if e.eq_ignore_ascii_case("false") {
        return Ok(Val::Bool(false));
    }
    if let Some((lhs, rhs)) = e.split_once('+') {
        return Ok(Val::Num(eval_num(lhs, vars)?.saturating_add(eval_num(rhs, vars)?)));
    }
    if let Some((lhs, rhs)) = e.split_once('-') {
        return Ok(Val::Num(eval_num(lhs, vars)?.saturating_sub(eval_num(rhs, vars)?)));
    }
    if let Ok(n) = e.parse::<u32>() {
        return Ok(Val::Num(n));
    }
    vars.get(e)
        .cloned()
        .ok_or_else(|| format!("undefined variable '{e}'"))
}

fn eval_num(expr: &str, vars: &HashMap<String, Val>) -> Result<u32, String> {
    match eval_expr(expr, vars)? {
        Val::Num(n) => Ok(n),
        _ => Err(format!("expected number in '{}'", expr.trim())),
    }
}

fn eval_str(expr: &str, vars: &HashMap<String, Val>) -> Result<String, String> {
    Ok(match eval_expr(expr, vars)? {
        Val::Str(s) => s,
        Val::Num(n) => n.to_string(),
        Val::Bool(b) => b.to_string(),
    })
}

fn eval_bool(expr: &str, vars: &HashMap<String, Val>) -> Result<bool, String> {
    match eval_expr(expr, vars)? {
        Val::Bool(b) => Ok(b),
        _ => Err(format!("expected true/false in '{}'", expr.trim())),
    }
}

fn eval_cond(cond: &str, vars: &HashMap<String, Val>) -> Result<bool, String> {
    for op in ["==", "!=", ">=", "<=", ">", "<"] {
        if let Some((lhs, rhs)) = cond.split_once(op) {
            return match (eval_expr(lhs, vars)?, eval_expr(rhs, vars)?) {
                (Val::Num(a), Val::Num(b)) => Ok(match op {
                    "==" => a == b,
                    "!=" => a != b,
                    ">=" => a >= b,
                    "<=" => a <= b,
                    ">" => a > b,
                    "<" => a < b,
                    _ => unreachable!(),
                }),
                (Val::Str(a), Val::Str(b)) if op == "==" || op == "!=" => {
                    Ok((a == b) == (op == "=="))
                }
                (Val::Bool(a), Val::Bool(b)) if op == "==" || op == "!=" => {
                    Ok((a == b) == (op == "=="))
                }
                (Val::Str(_), Val::Str(_)) | (Val::Bool(_), Val::Bool(_)) => {
                    Err(format!("operator '{op}' only works on numbers"))
                }
                _ => Err("cannot compare values of different types".into()),
            };
        }
    }
    eval_bool(cond, vars)
}

fn parse_kv<T, F>(tokens: &[&str], key: &str, default: T, eval: F) -> Result<T, String>
where
    F: Fn(&str) -> Result<T, String>,
{
    tokens
        .iter()
        .find_map(|tok| tok.split_once('=').filter(|(k, _)| *k == key).map(|(_, v)| v))
        .map(eval)
        .transpose()
        .map(|opt| opt.unwrap_or(default))
}

struct CompileCtx {
    name: String,
    element: String,
    effects: Vec<SpellEffect>,
    raw_mana: u32,
    vars: HashMap<String, Val>,
}

impl CompileCtx {
    fn add_effect(&mut self, effect: SpellEffect, mana_delta: u32) {
        self.effects.push(effect);
        self.raw_mana += mana_delta;
        self.vars.insert("mana".to_string(), Val::Num(self.raw_mana));
    }
}

fn indent_of(line: &str) -> usize {
    line.chars().take_while(|c| *c == ' ' || *c == '\t').count()
}

fn is_ignored(line: &str) -> bool {
    let t = line.trim();
    t.is_empty() || t.starts_with('#')
}

fn next_code_line(lines: &[(usize, &str)], mut idx: usize) -> usize {
    while idx < lines.len() && is_ignored(lines[idx].1) {
        idx += 1;
    }
    idx
}

fn skip_block(lines: &[(usize, &str)], mut i: usize, base_indent: usize) -> usize {
    while i < lines.len() {
        if !is_ignored(lines[i].1) && indent_of(lines[i].1) <= base_indent {
            break;
        }
        i += 1;
    }
    i
}

fn exec_block(
    hotkey: &str,
    lines: &[(usize, &str)],
    start: usize,
    base_indent: usize,
    ctx: &mut CompileCtx,
) -> Result<usize, String> {
    let mut i = start;
    while i < lines.len() {
        let (line_num, raw) = lines[i];
        let trimmed = raw.trim();
        if is_ignored(raw) {
            i += 1;
            continue;
        }

        let err = |msg: String| format!("[{hotkey}] Line {line_num}: {msg}");
        let indent = indent_of(raw);
        if indent < base_indent {
            break;
        }
        if indent > base_indent {
            return Err(err("unexpected indentation".into()));
        }

        // Variable declaration
        if let Some(rest) = trimmed.strip_prefix("let ") {
            let (var_name, expr) = rest
                .split_once('=')
                .ok_or_else(|| err("expected 'let name = value'".into()))?;
            let key = var_name.trim();
            if key.is_empty() || key == "mana" {
                return Err(err(format!("invalid or reserved variable '{key}'")));
            }
            let val = eval_expr(expr, &ctx.vars).map_err(err)?;
            ctx.vars.insert(key.to_string(), val);
            i += 1;
            continue;
        }

        // Repeat loop
        if let Some(rest) = trimmed.strip_prefix("repeat ") {
            let count_expr = rest
                .strip_suffix(':')
                .ok_or_else(|| err("repeat must end with ':'".into()))?;
            let count = eval_num(count_expr, &ctx.vars).map_err(err)?;
            if count > MAX_REPEAT {
                return Err(err(format!("repeat count {count} exceeds max ({MAX_REPEAT})")));
            }
            let body_start = next_code_line(lines, i + 1);
            if body_start >= lines.len() || indent_of(lines[body_start].1) <= base_indent {
                return Err(err("expected indented block after repeat".into()));
            }
            let child_indent = indent_of(lines[body_start].1);
            if count == 0 {
                i = skip_block(lines, body_start, base_indent);
            } else {
                for _ in 0..count {
                    i = exec_block(hotkey, lines, body_start, child_indent, ctx)?;
                }
            }
            continue;
        }

        // Conditional branch
        if let Some(rest) = trimmed.strip_prefix("if ") {
            let cond_expr = rest
                .strip_suffix(':')
                .ok_or_else(|| err("if must end with ':'".into()))?;
            let cond_true = eval_cond(cond_expr, &ctx.vars).map_err(err)?;
            let then_start = next_code_line(lines, i + 1);
            if then_start >= lines.len() || indent_of(lines[then_start].1) <= base_indent {
                return Err(err("expected indented block after if".into()));
            }
            let child_indent = indent_of(lines[then_start].1);
            let after_then = if cond_true {
                exec_block(hotkey, lines, then_start, child_indent, ctx)?
            } else {
                skip_block(lines, then_start, base_indent)
            };

            let peek = next_code_line(lines, after_then);
            if peek < lines.len()
                && indent_of(lines[peek].1) == base_indent
                && lines[peek].1.trim() == "else:"
            {
                let else_start = next_code_line(lines, peek + 1);
                if else_start >= lines.len() || indent_of(lines[else_start].1) <= base_indent {
                    return Err(format!("[{hotkey}] Line {}: expected indented block after else", lines[peek].0));
                }
                let else_indent = indent_of(lines[else_start].1);
                i = if !cond_true {
                    exec_block(hotkey, lines, else_start, else_indent, ctx)?
                } else {
                    skip_block(lines, else_start, base_indent)
                };
            } else {
                i = after_then;
            }
            continue;
        }

        let parts: Vec<&str> = trimmed.split_whitespace().collect();

        // Variable reassignment
        if !matches!(parts[0], "projectile" | "aoe" | "apply" | "name" | "element")
            && trimmed.contains('=')
        {
            let (var_name, expr) = trimmed.split_once('=').unwrap();
            let key = var_name.trim();
            if key == "mana" || !ctx.vars.contains_key(key) {
                return Err(err(format!("cannot assign '{key}'")));
            }
            let val = eval_expr(expr, &ctx.vars).map_err(err)?;
            ctx.vars.insert(key.to_string(), val);
            i += 1;
            continue;
        }

        // Spell statements
        match parts[0] {
            "name" => {
                let rest = trimmed.strip_prefix("name").unwrap_or("").trim();
                if rest.is_empty() {
                    return Err(err("name cannot be empty".into()));
                }
                ctx.name = eval_str(rest, &ctx.vars).map_err(err)?;
            }
            "element" => {
                let raw_el = parts.get(1).copied().unwrap_or("\"frost\"");
                let el = eval_str(raw_el, &ctx.vars).map_err(err)?.to_lowercase();
                if !matches!(el.as_str(), "frost" | "peppermint" | "starlight") {
                    return Err(err("element must be frost, peppermint, or starlight".into()));
                }
                ctx.element = el;
            }
            "projectile" => {
                let args = &parts[1..];
                let range = parse_kv(args, "range", 4, |v| eval_num(v, &ctx.vars)).map_err(err)?;
                let damage = parse_kv(args, "damage", 8, |v| eval_num(v, &ctx.vars)).map_err(err)?;
                let persistent = parse_kv(args, "persistent", false, |v| eval_bool(v, &ctx.vars)).map_err(err)?;
                ctx.add_effect(
                    SpellEffect::Projectile { range, damage, persistent },
                    damage.div_ceil(4) + u32::from(persistent),
                );
            }
            "aoe" => {
                let args = &parts[1..];
                let radius = parse_kv(args, "radius", 2, |v| eval_num(v, &ctx.vars)).map_err(err)?;
                let damage = parse_kv(args, "damage", 10, |v| eval_num(v, &ctx.vars)).map_err(err)?;
                ctx.add_effect(SpellEffect::Aoe { radius, damage }, damage.div_ceil(4) + 2);
            }
            "apply" => {
                let raw_eff = parts.get(1).copied().unwrap_or("\"freeze\"");
                let effect = eval_str(raw_eff, &ctx.vars).map_err(err)?;
                let duration = parse_kv(&parts[1..], "duration", 2, |v| eval_num(v, &ctx.vars)).map_err(err)?;
                ctx.add_effect(SpellEffect::Status { effect, duration }, 1);
            }
            other => return Err(err(format!("unknown spell statement '{other}'"))),
        }
        i += 1;
    }
    Ok(i)
}

fn compile_ctx(hotkey: &str, code: &str) -> Result<CompileCtx, String> {
    let lines: Vec<(usize, &str)> = code.lines().enumerate().map(|(i, l)| (i + 1, l)).collect();
    let mut ctx = CompileCtx {
        name: format!("Spell {}", hotkey.to_uppercase()),
        element: "frost".to_string(),
        effects: Vec::new(),
        raw_mana: 0,
        vars: HashMap::from([("mana".to_string(), Val::Num(0))]),
    };
    exec_block(hotkey, &lines, 0, 0, &mut ctx)?;
    Ok(ctx)
}

fn parse_spell(hotkey: &str, code: &str) -> Result<Option<CompiledSpell>, String> {
    let ctx = compile_ctx(hotkey, code)?;
    if ctx.effects.is_empty() {
        return Ok(None);
    }

    let mana_cost = ctx.raw_mana.max(1);
    if mana_cost > MAX_MANA {
        return Err(format!(
            "[{}] '{}' costs {} mana (max allowed is {})",
            hotkey.to_uppercase(),
            ctx.name,
            mana_cost,
            MAX_MANA
        ));
    }

    Ok(Some(CompiledSpell {
        name: ctx.name,
        element: ctx.element,
        mana_cost,
        effects: ctx.effects,
    }))
}

// --- 4. TAURI COMMANDS ---

#[derive(Debug, Serialize)]
pub struct EtchResult {
    pub slots: HashMap<String, Option<CompiledSpell>>,
    pub saved_to: String,
    pub game_launched: bool,
}

#[tauri::command]
fn preview_mana(hotkey: String, code: String) -> Result<u32, String> {
    let ctx = compile_ctx(&hotkey, &code)?;
    Ok(if ctx.effects.is_empty() { 0 } else { ctx.raw_mana.max(1) })
}

#[tauri::command]
fn etch_and_launch(
    state: State<'_, AppState>,
    scripts: HashMap<String, String>,
) -> Result<EtchResult, String> {
    let slots: HashMap<String, Option<CompiledSpell>> = HOTKEYS
        .iter()
        .map(|&key| {
            let code = scripts.get(key).map(String::as_str).unwrap_or("");
            Ok((key.to_string(), parse_spell(key, code)?))
        })
        .collect::<Result<_, String>>()?;

    // 1. Atomically write compiled spells to `hack-kstate-2026/etched_spells.json`
    let save_path = spell_save_path();
    let tmp_path = save_path.with_extension("json.tmp");
    let json = serde_json::to_string_pretty(&EtchedSaveFile { slots: slots.clone() })
        .map_err(|e| e.to_string())?;

    fs::write(&tmp_path, json).map_err(|e| format!("Failed writing temp spell file: {e}"))?;
    fs::rename(&tmp_path, &save_path).map_err(|e| format!("Failed saving etched_spells.json: {e}"))?;

    // 2. Launch `hack-kstate-2026/game/main.py` if not already running
    let mut proc_guard = state.game_process.lock().map_err(|e| e.to_string())?;
    let still_running = proc_guard
        .as_mut()
        .and_then(|child| child.try_wait().ok())
        .is_some_and(|status| status.is_none());

    let mut game_launched = false;
    if !still_running {
        let root = project_root();
        let game_dir = root.join("game");
        let game_script = game_dir.join("main.py");
        if game_script.exists() {
            let child = Command::new("python3")
                .arg(&game_script)
                .env("GRIMOIRE_SPELLS_PATH", &save_path)
                .current_dir(&game_dir)
                .spawn()
                .map_err(|e| format!("Spells saved, but failed to start game/main.py: {e}"))?;
            *proc_guard = Some(child);
            game_launched = true;
        } else {
            return Err(format!(
                "Spells saved to {}, but missing entrypoint: {}",
                save_path.display(),
                game_script.display()
            ));
        }
    }

    Ok(EtchResult {
        slots,
        saved_to: save_path.to_string_lossy().into_owned(),
        game_launched,
    })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(AppState {
            game_process: Mutex::new(None),
        })
        .invoke_handler(tauri::generate_handler![preview_mana, etch_and_launch])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}