use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Arc;
use tauri::State;
use tokio::net::TcpListener;
use tokio::sync::{mpsc, Mutex};
use tokio_tungstenite::{accept_async, tungstenite::Message};

const MAX_MANA: u32 = 20;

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

// --- 2. SHARED APP STATE ---

struct AppState {
    to_python: Arc<Mutex<Option<mpsc::UnboundedSender<String>>>>,
    last_sync_json: Arc<Mutex<Option<String>>>, // Cached so Python gets spells if it connects late
}

// --- 3. SPELL PARSER (LINE-BY-LINE COMPILER) ---

fn strip_quotes(s: &str) -> String {
    s.trim().trim_matches('"').trim_matches('\'').to_string()
}

fn parse_kv_u32(tokens: &[&str], key: &str, default: u32) -> u32 {
    for tok in tokens {
        if let Some((k, v)) = tok.split_once('=') {
            if k == key {
                if let Ok(num) = v.parse::<u32>() {
                    return num;
                }
            }
        }
    }
    default
}

fn parse_kv_bool(tokens: &[&str], key: &str, default: bool) -> bool {
    for tok in tokens {
        if let Some((k, v)) = tok.split_once('=') {
            if k == key {
                return v.eq_ignore_ascii_case("true");
            }
        }
    }
    default
}

fn parse_spell(hotkey: &str, code: &str) -> Result<Option<CompiledSpell>, String> {
    let mut name = format!("Spell {}", hotkey.to_uppercase());
    let mut element = "frost".to_string();
    let mut effects: Vec<SpellEffect> = Vec::new();
    let mut raw_mana: u32 = 0;

    for (idx, raw_line) in code.lines().enumerate() {
        let line_num = idx + 1;
        let line = raw_line.trim();

        // Skip blank lines and comments
        if line.is_empty() || line.starts_with('#') {
            continue;
        }

        let parts: Vec<&str> = line.split_whitespace().collect();
        match parts[0] {
            "name" => {
                let rest = line.strip_prefix("name").unwrap_or("").trim();
                if rest.is_empty() {
                    return Err(format!("[{}] Line {}: name cannot be empty", hotkey, line_num));
                }
                name = strip_quotes(rest);
            }
            "element" => {
                let el = strip_quotes(parts.get(1).unwrap_or(&"frost")).to_lowercase();
                if !matches!(el.as_str(), "frost" | "peppermint" | "starlight") {
                    return Err(format!(
                        "[{}] Line {}: element must be frost, peppermint, or starlight",
                        hotkey, line_num
                    ));
                }
                element = el;
            }
            "projectile" => {
                let range = parse_kv_u32(&parts[1..], "range", 4);
                let damage = parse_kv_u32(&parts[1..], "damage", 8);
                let persistent = parse_kv_bool(&parts[1..], "persistent", false);
                effects.push(SpellEffect::Projectile { range, damage, persistent });
                // +1 mana per 4 damage (rounded up), +1 if persistent
                raw_mana += damage.div_ceil(4) + if persistent { 1 } else { 0 };
            }
            "aoe" => {
                let radius = parse_kv_u32(&parts[1..], "radius", 2);
                let damage = parse_kv_u32(&parts[1..], "damage", 10);
                effects.push(SpellEffect::Aoe { radius, damage });
                // +2 base AoE cost, +1 mana per 4 damage
                raw_mana += damage.div_ceil(4) + 2;
            }
            "apply" => {
                let effect = strip_quotes(parts.get(1).unwrap_or(&"freeze"));
                let duration = parse_kv_u32(&parts[1..], "duration", 2);
                effects.push(SpellEffect::Status { effect, duration });
                raw_mana += 1;
            }
            other => {
                return Err(format!(
                    "[{}] Line {}: unknown spell command '{}'",
                    hotkey, line_num, other
                ));
            }
        }
    }

    // Empty slot unbinds the hotkey
    if effects.is_empty() {
        return Ok(None);
    }

    // Enforce minimum 1 mana and maximum 20 mana
    let mana_cost = raw_mana.max(1);
    if mana_cost > MAX_MANA {
        return Err(format!(
            "[{}] '{}' costs {} mana (max allowed is {})",
            hotkey.to_uppercase(),
            name,
            mana_cost,
            MAX_MANA
        ));
    }

    Ok(Some(CompiledSpell {
        name,
        element,
        mana_cost,
        effects,
    }))
}

// --- 4. TAURI COMMAND (CALLED BY SPELL IDE) ---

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

    // Cache latest payload for reconnecting Python clients
    *state.last_sync_json.lock().await = Some(payload.clone());

    // Push to Python immediately if connected
    if let Some(tx) = state.to_python.lock().await.as_ref() {
        let _ = tx.send(payload);
    }

    Ok(slots)
}

// --- 5. ENTRYPOINT & WEBSOCKET SERVER ---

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
            // Start local WebSocket server for the Python 3D game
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

                        // Send cached spells immediately on connect
                        if let Some(cached) = last_sync_conn.lock().await.clone() {
                            let _ = tx_out.send(cached);
                        }

                        *to_python_conn.lock().await = Some(tx_out);

                        // Forward outgoing messages to WebSocket
                        let writer = tauri::async_runtime::spawn(async move {
                            while let Some(msg) = rx_out.recv().await {
                                if ws_write.send(Message::Text(msg.into())).await.is_err() {
                                    break;
                                }
                            }
                        });

                        // Keep connection open until Python disconnects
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

// --- 6. UNIT TESTS ---

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_persistent_projectile_and_mana() {
        let code = r#"
            name "Evergreen Spear"
            element "frost"
            projectile range=6 damage=10 persistent=true
            apply "freeze" duration=2
        "#;

        let spell = parse_spell("i", code).unwrap().expect("expected Some(spell)");
        assert_eq!(spell.name, "Evergreen Spear");
        assert_eq!(spell.element, "frost");
        assert_eq!(spell.mana_cost, 5); // ceil(10/4)=3 + 1 (persistent) + 1 (apply)
        assert_eq!(spell.effects.len(), 2);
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

    #[test]
    fn empty_slot_returns_none() {
        let code = "# Just a comment\n   \n";
        assert!(parse_spell("l", code).unwrap().is_none());
    }

    #[test]
    fn catches_unknown_command_with_line_number() {
        let code = "name \"Bad\"\nfireball 10";
        let err = parse_spell("j", code).unwrap_err();
        assert!(err.contains("Line 2"));
        assert!(err.contains("unknown spell command"));
    }

    #[test]
    fn rejects_invalid_element() {
        let code = "element \"banana\"\naoe radius=2 damage=5";
        let err = parse_spell("k", code).unwrap_err();
        assert!(err.contains("frost, peppermint, or starlight"));
    }
}