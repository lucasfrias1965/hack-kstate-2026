// src-tauri/src/lib.rs
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Arc;
use tauri::State;
use tokio::net::TcpListener;
use tokio::sync::{mpsc, Mutex};
use tokio_tungstenite::{accept_async, tungstenite::Message};

const MAX_MANA: u32 = 20;
const MAX_REPEAT: u32 = 10;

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
struct SyncSpellsMsg {
    #[serde(rename = "type")]
    msg_type: String,
    slots: HashMap<String, Option<CompiledSpell>>,
}

struct AppState {
    to_python: Arc<Mutex<Option<mpsc::UnboundedSender<String>>>>,
    last_sync_json: Arc<Mutex<Option<String>>>, // Cached so Python gets spells if it connects late
}

// --- 2. PSEUDOCODE VARIABLES, EXPRESSIONS & CONDITIONALS ---

#[derive(Debug, Clone)]
enum Val {
    Num(u32),
    Str(String),
    Bool(bool),
}

fn strip_quotes(s: &str) -> String {
    s.trim().trim_matches('"').trim_matches('\'').to_string()
}

fn eval_expr(expr: &str, vars: &HashMap<String, Val>) -> Result<Val, String> {
    let e = expr.trim();

    if (e.starts_with('"') && e.ends_with('"')) || (e.starts_with('\'') && e.ends_with('\'')) {
        return Ok(Val::Str(strip_quotes(e)));
    }
    if e.eq_ignore_ascii_case("true") {
        return Ok(Val::Bool(true));
    }
    if e.eq_ignore_ascii_case("false") {
        return Ok(Val::Bool(false));
    }
    if let Some((lhs, rhs)) = e.split_once('+') {
        let a = eval_num(lhs, vars)?;
        let b = eval_num(rhs, vars)?;
        return Ok(Val::Num(a.saturating_add(b)));
    }
    if let Some((lhs, rhs)) = e.split_once('-') {
        let a = eval_num(lhs, vars)?;
        let b = eval_num(rhs, vars)?;
        return Ok(Val::Num(a.saturating_sub(b)));
    }
    if let Ok(n) = e.parse::<u32>() {
        return Ok(Val::Num(n));
    }

    vars.get(e)
        .cloned()
        .ok_or_else(|| format!("undefined variable '{}'", e))
}

fn eval_num(expr: &str, vars: &HashMap<String, Val>) -> Result<u32, String> {
    match eval_expr(expr, vars)? {
        Val::Num(n) => Ok(n),
        _ => Err(format!("expected number in '{}'", expr.trim())),
    }
}

fn eval_str(expr: &str, vars: &HashMap<String, Val>) -> Result<String, String> {
    match eval_expr(expr, vars)? {
        Val::Str(s) => Ok(s),
        Val::Num(n) => Ok(n.to_string()),
        Val::Bool(b) => Ok(b.to_string()),
    }
}

fn eval_bool(expr: &str, vars: &HashMap<String, Val>) -> Result<bool, String> {
    match eval_expr(expr, vars)? {
        Val::Bool(b) => Ok(b),
        _ => Err(format!("expected true/false in '{}'", expr.trim())),
    }
}

// Evaluates comparisons: ==, !=, >=, <=, >, <
fn eval_cond(cond: &str, vars: &HashMap<String, Val>) -> Result<bool, String> {
    let ops = ["==", "!=", ">=", "<=", ">", "<"];
    for op in ops {
        if let Some((lhs, rhs)) = cond.split_once(op) {
            let l = eval_expr(lhs, vars)?;
            let r = eval_expr(rhs, vars)?;
            return match (l, r) {
                (Val::Num(a), Val::Num(b)) => Ok(match op {
                    "==" => a == b,
                    "!=" => a != b,
                    ">=" => a >= b,
                    "<=" => a <= b,
                    ">" => a > b,
                    "<" => a < b,
                    _ => false,
                }),
                (Val::Str(a), Val::Str(b)) => Ok(match op {
                    "==" => a == b,
                    "!=" => a != b,
                    _ => return Err(format!("operator '{}' only works on numbers", op)),
                }),
                (Val::Bool(a), Val::Bool(b)) => Ok(match op {
                    "==" => a == b,
                    "!=" => a != b,
                    _ => return Err(format!("operator '{}' only works on numbers", op)),
                }),
                _ => Err("cannot compare values of different types".into()),
            };
        }
    }
    eval_bool(cond, vars)
}

fn parse_kv_u32(tokens: &[&str], key: &str, default: u32, vars: &HashMap<String, Val>) -> Result<u32, String> {
    for tok in tokens {
        if let Some((k, v)) = tok.split_once('=') {
            if k == key {
                return eval_num(v, vars);
            }
        }
    }
    Ok(default)
}

fn parse_kv_bool(tokens: &[&str], key: &str, default: bool, vars: &HashMap<String, Val>) -> Result<bool, String> {
    for tok in tokens {
        if let Some((k, v)) = tok.split_once('=') {
            if k == key {
                return eval_bool(v, vars);
            }
        }
    }
    Ok(default)
}

// --- 3. PSEUDOCODE COMPILER (VARIABLES, LOOPS & CONDITIONALS) ---

struct CompileCtx {
    name: String,
    element: String,
    effects: Vec<SpellEffect>,
    raw_mana: u32,
    vars: HashMap<String, Val>,
}

fn indent_of(line: &str) -> usize {
    line.chars().take_while(|c| *c == ' ' || *c == '\t').count()
}

fn skip_block(lines: &[(usize, &str)], start: usize, base_indent: usize) -> usize {
    let mut i = start;
    while i < lines.len() {
        let trimmed = lines[i].1.trim();
        if !trimmed.is_empty() && !trimmed.starts_with('#') && indent_of(lines[i].1) <= base_indent {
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

        if trimmed.is_empty() || trimmed.starts_with('#') {
            i += 1;
            continue;
        }

        let indent = indent_of(raw);
        if indent < base_indent {
            break;
        }
        if indent > base_indent {
            return Err(format!("[{}] Line {}: unexpected indentation", hotkey, line_num));
        }

        // Variable declaration: `let dmg = 10`
        if let Some(rest) = trimmed.strip_prefix("let ") {
            let (var_name, expr) = rest
                .split_once('=')
                .ok_or_else(|| format!("[{}] Line {}: expected 'let name = value'", hotkey, line_num))?;
            let key = var_name.trim();
            if key.is_empty() {
                return Err(format!("[{}] Line {}: missing variable name", hotkey, line_num));
            }
            if key == "mana" {
                return Err(format!("[{}] Line {}: 'mana' is reserved and read-only", hotkey, line_num));
            }
            let val = eval_expr(expr, &ctx.vars)
                .map_err(|e| format!("[{}] Line {}: {}", hotkey, line_num, e))?;
            ctx.vars.insert(key.to_string(), val);
            i += 1;
            continue;
        }

        // Loop block: `repeat 3:` or `repeat shots:`
        if let Some(rest) = trimmed.strip_prefix("repeat ") {
            let count_expr = rest
                .strip_suffix(':')
                .ok_or_else(|| format!("[{}] Line {}: repeat must end with ':'", hotkey, line_num))?;
            let count = eval_num(count_expr, &ctx.vars)
                .map_err(|e| format!("[{}] Line {}: {}", hotkey, line_num, e))?;

            if count > MAX_REPEAT {
                return Err(format!(
                    "[{}] Line {}: repeat count {} exceeds max ({})",
                    hotkey, line_num, count, MAX_REPEAT
                ));
            }

            let mut next_i = i + 1;
            while next_i < lines.len() && (lines[next_i].1.trim().is_empty() || lines[next_i].1.trim().starts_with('#')) {
                next_i += 1;
            }
            if next_i >= lines.len() || indent_of(lines[next_i].1) <= base_indent {
                return Err(format!("[{}] Line {}: expected indented block after repeat", hotkey, line_num));
            }
            let child_indent = indent_of(lines[next_i].1);

            if count == 0 {
                i = skip_block(lines, next_i, base_indent);
            } else {
                let mut end_of_block = next_i;
                for _ in 0..count {
                    end_of_block = exec_block(hotkey, lines, next_i, child_indent, ctx)?;
                }
                i = end_of_block;
            }
            continue;
        }

        // Conditional block: `if mana > 10:` with optional `else:`
        if let Some(rest) = trimmed.strip_prefix("if ") {
            let cond_expr = rest
                .strip_suffix(':')
                .ok_or_else(|| format!("[{}] Line {}: if statement must end with ':'", hotkey, line_num))?;
            let cond_true = eval_cond(cond_expr, &ctx.vars)
                .map_err(|e| format!("[{}] Line {}: {}", hotkey, line_num, e))?;

            let mut then_start = i + 1;
            while then_start < lines.len()
                && (lines[then_start].1.trim().is_empty() || lines[then_start].1.trim().starts_with('#'))
            {
                then_start += 1;
            }
            if then_start >= lines.len() || indent_of(lines[then_start].1) <= base_indent {
                return Err(format!("[{}] Line {}: expected indented block after if", hotkey, line_num));
            }
            let child_indent = indent_of(lines[then_start].1);

            let after_then = if cond_true {
                exec_block(hotkey, lines, then_start, child_indent, ctx)?
            } else {
                skip_block(lines, then_start, base_indent)
            };

            let mut peek = after_then;
            while peek < lines.len() && (lines[peek].1.trim().is_empty() || lines[peek].1.trim().starts_with('#')) {
                peek += 1;
            }

            if peek < lines.len() && indent_of(lines[peek].1) == base_indent && lines[peek].1.trim() == "else:" {
                let mut else_start = peek + 1;
                while else_start < lines.len()
                    && (lines[else_start].1.trim().is_empty() || lines[else_start].1.trim().starts_with('#'))
                {
                    else_start += 1;
                }
                if else_start >= lines.len() || indent_of(lines[else_start].1) <= base_indent {
                    return Err(format!("[{}] Line {}: expected indented block after else", hotkey, lines[peek].0));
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

        // Variable reassignment: `dmg = dmg + 4`
        if !trimmed.starts_with("projectile")
            && !trimmed.starts_with("aoe")
            && !trimmed.starts_with("apply")
            && !trimmed.starts_with("name")
            && !trimmed.starts_with("element")
            && trimmed.contains('=')
        {
            let (var_name, expr) = trimmed.split_once('=').unwrap();
            let key = var_name.trim();
            if key == "mana" {
                return Err(format!("[{}] Line {}: 'mana' is read-only", hotkey, line_num));
            }
            if !ctx.vars.contains_key(key) {
                return Err(format!("[{}] Line {}: variable '{}' not declared (use 'let')", hotkey, line_num, key));
            }
            let val = eval_expr(expr, &ctx.vars)
                .map_err(|e| format!("[{}] Line {}: {}", hotkey, line_num, e))?;
            ctx.vars.insert(key.to_string(), val);
            i += 1;
            continue;
        }

        // Spell statements
        let parts: Vec<&str> = trimmed.split_whitespace().collect();
        match parts[0] {
            "name" => {
                let rest = trimmed.strip_prefix("name").unwrap_or("").trim();
                if rest.is_empty() {
                    return Err(format!("[{}] Line {}: name cannot be empty", hotkey, line_num));
                }
                ctx.name = eval_str(rest, &ctx.vars)
                    .map_err(|e| format!("[{}] Line {}: {}", hotkey, line_num, e))?;
            }
            "element" => {
                let raw_el = parts.get(1).copied().unwrap_or("\"frost\"");
                let el = eval_str(raw_el, &ctx.vars)
                    .map_err(|e| format!("[{}] Line {}: {}", hotkey, line_num, e))?
                    .to_lowercase();
                if !matches!(el.as_str(), "frost" | "peppermint" | "starlight") {
                    return Err(format!(
                        "[{}] Line {}: element must be frost, peppermint, or starlight",
                        hotkey, line_num
                    ));
                }
                ctx.element = el;
            }
            "projectile" => {
                let range = parse_kv_u32(&parts[1..], "range", 4, &ctx.vars)
                    .map_err(|e| format!("[{}] Line {}: {}", hotkey, line_num, e))?;
                let damage = parse_kv_u32(&parts[1..], "damage", 8, &ctx.vars)
                    .map_err(|e| format!("[{}] Line {}: {}", hotkey, line_num, e))?;
                let persistent = parse_kv_bool(&parts[1..], "persistent", false, &ctx.vars)
                    .map_err(|e| format!("[{}] Line {}: {}", hotkey, line_num, e))?;

                ctx.effects.push(SpellEffect::Projectile { range, damage, persistent });
                ctx.raw_mana += damage.div_ceil(4) + if persistent { 1 } else { 0 };
                ctx.vars.insert("mana".to_string(), Val::Num(ctx.raw_mana));
            }
            "aoe" => {
                let radius = parse_kv_u32(&parts[1..], "radius", 2, &ctx.vars)
                    .map_err(|e| format!("[{}] Line {}: {}", hotkey, line_num, e))?;
                let damage = parse_kv_u32(&parts[1..], "damage", 10, &ctx.vars)
                    .map_err(|e| format!("[{}] Line {}: {}", hotkey, line_num, e))?;

                ctx.effects.push(SpellEffect::Aoe { radius, damage });
                ctx.raw_mana += damage.div_ceil(4) + 2;
                ctx.vars.insert("mana".to_string(), Val::Num(ctx.raw_mana));
            }
            "apply" => {
                let raw_eff = parts.get(1).copied().unwrap_or("\"freeze\"");
                let effect = eval_str(raw_eff, &ctx.vars)
                    .map_err(|e| format!("[{}] Line {}: {}", hotkey, line_num, e))?;
                let duration = parse_kv_u32(&parts[1..], "duration", 2, &ctx.vars)
                    .map_err(|e| format!("[{}] Line {}: {}", hotkey, line_num, e))?;

                ctx.effects.push(SpellEffect::Status { effect, duration });
                ctx.raw_mana += 1;
                ctx.vars.insert("mana".to_string(), Val::Num(ctx.raw_mana));
            }
            other => {
                return Err(format!(
                    "[{}] Line {}: unknown spell statement '{}'",
                    hotkey, line_num, other
                ));
            }
        }

        i += 1;
    }

    Ok(i)
}

fn parse_spell(hotkey: &str, code: &str) -> Result<Option<CompiledSpell>, String> {
    let lines: Vec<(usize, &str)> = code
        .lines()
        .enumerate()
        .map(|(idx, l)| (idx + 1, l))
        .collect();

    let mut vars = HashMap::new();
    vars.insert("mana".to_string(), Val::Num(0));

    let mut ctx = CompileCtx {
        name: format!("Spell {}", hotkey.to_uppercase()),
        element: "frost".to_string(),
        effects: Vec::new(),
        raw_mana: 0,
        vars,
    };

    exec_block(hotkey, &lines, 0, 0, &mut ctx)?;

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

// --- 4. TAURI COMMAND & WEBSOCKET SERVER ---

#[tauri::command]
async fn sync_spells(
    state: State<'_, AppState>,
    scripts: HashMap<String, String>,
) -> Result<HashMap<String, Option<CompiledSpell>>, String> {
    let mut slots: HashMap<String, Option<CompiledSpell>> = HashMap::new();

    for key in ["i", "j", "k", "l"] {
        let code = scripts.get(key).map(|s| s.as_str()).unwrap_or("");
        let compiled = parse_spell(key, code)?;
        slots.insert(key.to_string(), compiled);
    }

    let payload = serde_json::to_string(&SyncSpellsMsg {
        msg_type: "sync_spells".into(),
        slots: slots.clone(),
    })
    .map_err(|e| e.to_string())?;

    *state.last_sync_json.lock().await = Some(payload.clone());

    if let Some(tx) = state.to_python.lock().await.as_ref() {
        let _ = tx.send(payload);
    }

    Ok(slots)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let to_python: Arc<Mutex<Option<mpsc::UnboundedSender<String>>>> = Arc::new(Mutex::new(None));
    let last_sync_json: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));

    let to_python_ws = to_python.clone();
    let last_sync_ws = last_sync_json.clone();

    tauri::Builder::default()
        .manage(AppState {
            to_python,
            last_sync_json,
        })
        .setup(move |_app| {
            tauri::async_runtime::spawn(async move {
                let listener = TcpListener::bind("127.0.0.1:9001")
                    .await
                    .expect("Failed to bind 127.0.0.1:9001");

                while let Ok((stream, _)) = listener.accept().await {
                    let to_python_conn = to_python_ws.clone();
                    let last_sync_conn = last_sync_ws.clone();

                    tauri::async_runtime::spawn(async move {
                        let Ok(ws_stream) = accept_async(stream).await else { return };
                        let (mut ws_write, mut ws_read) = ws_stream.split();
                        let (tx_out, mut rx_out) = mpsc::unbounded_channel::<String>();

                        if let Some(cached) = last_sync_conn.lock().await.clone() {
                            let _ = tx_out.send(cached);
                        }

                        *to_python_conn.lock().await = Some(tx_out);

                        let writer = tauri::async_runtime::spawn(async move {
                            while let Some(msg) = rx_out.recv().await {
                                if ws_write.send(Message::Text(msg.into())).await.is_err() {
                                    break;
                                }
                            }
                        });

                        while let Some(Ok(_)) = ws_read.next().await {}

                        writer.abort();
                        *to_python_conn.lock().await = None;
                    });
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![sync_spells])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

// --- 5. UNIT TESTS ---

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compiles_variables_and_repeat_loop() {
        let code = r#"
            name "Icicle Barrage"
            let elem = "frost"
            let dmg = 4
            let shots = 3
            element elem

            repeat shots:
                projectile range=5 damage=dmg persistent=false
                dmg = dmg + 4
        "#;

        let spell = parse_spell("i", code).unwrap().expect("expected Some(spell)");
        assert_eq!(spell.name, "Icicle Barrage");
        assert_eq!(spell.effects.len(), 3);
        assert_eq!(spell.mana_cost, 6);
    }

    #[test]
    fn evaluates_live_mana_condition_with_repeat() {
        let code = r#"
            name "Starlight Nova"
            let power = 32
            element "starlight"

            aoe radius=3 damage=power
            apply "burn" duration=2

            if mana > 10:
                repeat 2:
                    projectile range=4 damage=4 persistent=false
            else:
                apply "chill" duration=1
        "#;

        let spell = parse_spell("k", code).unwrap().expect("expected Some(spell)");
        // aoe(8+2) + apply(1) = 11 mana -> enters `if mana > 10` -> adds 2 projectiles (1+1) = 13 mana
        assert_eq!(spell.effects.len(), 4);
        assert_eq!(spell.mana_cost, 13);
    }

    #[test]
    fn rejects_spells_over_max_mana() {
        let code = r#"
            name "Overcharged Nova"
            aoe radius=5 damage=80
        "#;

        let err = parse_spell("k", code).unwrap_err();
        assert!(err.contains("max allowed is 20"));
    }
}