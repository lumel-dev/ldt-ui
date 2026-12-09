//! La terminal embebida de la vista "Agentes": un PTY que corre el cliente de Herdr.
//!
//! Herdr no se modifica ni se reimplementa: su servidor es el que tiene los agentes y las
//! sesiones, y aca solo se le engancha un cliente, igual que si se lo abriera en Windows
//! Terminal. Por eso cerrar la app (o la vista) mata el **cliente**, nunca el servidor: los
//! agentes siguen corriendo y al volver a abrir se reengancha la misma sesion.
//!
//! - La salida del PTY va al frontend en bytes crudos por un `Channel` de Tauri (xterm.js
//!   decodifica el UTF-8 aunque un caracter venga partido entre dos lecturas).
//! - La entrada pasa por un solo thread escritor con una cola: si cada tecla fuera una tarea
//!   de `spawn_blocking`, dos teclas seguidas podrian llegar al reves.
//! - Hay una sola terminal a la vez. Abrir otra (un reload del WebView, el doble montaje de
//!   React en desarrollo) cierra la anterior.

use portable_pty::{ChildKiller, CommandBuilder, MasterPty, PtySize, native_pty_system};
use serde_json::{Value, json};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{Sender, channel};
use tauri::ipc::{Channel, InvokeResponseBody};

use crate::{Envelope, blocking, host_env_overrides, is_dir};

struct Session {
    id: u64,
    master: Box<dyn MasterPty + Send>,
    input: Sender<Vec<u8>>,
    killer: Box<dyn ChildKiller + Send + Sync>,
}

/// La terminal viva, si hay una. Es estado de Tauri (`app.manage`).
#[derive(Default)]
pub struct Terminal(Mutex<Option<Session>>);

static NEXT_ID: AtomicU64 = AtomicU64::new(1);

impl Terminal {
    /// Mata el cliente de Herdr de la terminal viva. El servidor sigue.
    pub fn close(&self) {
        if let Some(mut s) = self.0.lock().unwrap_or_else(|e| e.into_inner()).take() {
            let _ = s.killer.kill();
        }
    }
}

/// `herdr` a partir de `HERDR_BIN`, del PATH o de donde lo deja su instalador.
///
/// El PATH no alcanza: una app GUI hereda el del Explorer, y si Herdr se instalo despues de
/// iniciar sesion puede no tenerlo todavia.
fn find_herdr() -> Option<PathBuf> {
    if let Some(bin) = std::env::var_os("HERDR_BIN").filter(|b| !b.is_empty()) {
        return Some(bin.into());
    }
    let exe = if cfg!(windows) { "herdr.exe" } else { "herdr" };
    let path = std::env::var_os("PATH").unwrap_or_default();
    let mut candidates: Vec<PathBuf> = std::env::split_paths(&path).map(|d| d.join(exe)).collect();
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        candidates.push(Path::new(&local).join("Programs/Herdr/bin").join(exe));
    }
    if let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) {
        candidates.push(Path::new(&home).join(".local/bin").join(exe));
    }
    candidates.into_iter().find(|c| c.is_file())
}

/// En Windows, la ConPTY que trae Herdr en vez de la del sistema.
///
/// `portable-pty` pide `conpty.dll` por nombre y, si no hay una al lado del ejecutable, usa
/// la de `kernel32`. La de Windows 10 es vieja: no le pasa a la terminal los pedidos de
/// mouse de la app de adentro, y en Herdr no andaba ni un click. Herdr instala la ConPTY de
/// Microsoft (`Microsoft.Windows.Console.ConPTY`) junto a su binario, con `OpenConsole.exe`
/// en `conpty/<arch>/`, que es lo que usa para sus propios panes. Cargarla antes del primer
/// PTY alcanza: Windows le devuelve a `portable-pty` el modulo que ya esta cargado con ese
/// nombre. Si no esta, se sigue con la del sistema (anda todo menos el mouse).
#[cfg(windows)]
fn preload_herdr_conpty(herdr: &Path) {
    use std::os::windows::ffi::OsStrExt;
    use std::sync::Once;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn LoadLibraryW(name: *const u16) -> *mut std::ffi::c_void;
    }

    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        // El `herdr.exe` del PATH puede estar en una carpeta que es un junction a la release.
        // canonicalize devuelve `\\?\C:\...`, y conpty.dll arma con esa ruta la de
        // `OpenConsole.exe`: se le saca el prefijo.
        let real = std::fs::canonicalize(herdr).unwrap_or_else(|_| herdr.to_path_buf());
        let real = match real.to_str().and_then(|s| s.strip_prefix(r"\\?\")) {
            Some(plain) if !plain.starts_with("UNC") => PathBuf::from(plain),
            _ => real,
        };
        let Some(dll) = real.parent().map(|d| d.join("conpty").join("conpty.dll")).filter(|d| d.is_file()) else {
            return;
        };
        let wide: Vec<u16> = dll.as_os_str().encode_wide().chain(Some(0)).collect();
        // SAFETY: ruta terminada en 0; el modulo queda cargado mientras viva la app.
        unsafe { LoadLibraryW(wide.as_ptr()) };
    });
}

fn size(cols: u16, rows: u16) -> PtySize {
    PtySize { rows: rows.max(2), cols: cols.max(10), pixel_width: 0, pixel_height: 0 }
}

fn open_impl(app: tauri::AppHandle, cols: u16, rows: u16, cwd: Option<String>, out: Channel<InvokeResponseBody>) -> Envelope {
    use tauri::Manager;
    let term = app.state::<Terminal>();
    let Some(herdr) = find_herdr() else {
        return Envelope {
            ok: false,
            data: json!({ "missing": true }),
            error: Some("no encontre herdr: instalalo desde https://herdr.dev o defini HERDR_BIN".into()),
        };
    };
    term.close();

    #[cfg(windows)]
    preload_herdr_conpty(&herdr);
    let pair = match native_pty_system().openpty(size(cols, rows)) {
        Ok(p) => p,
        Err(e) => return Envelope::err(format!("no pude abrir una terminal: {e}")),
    };
    let mut cmd = CommandBuilder::new(&herdr);
    // Donde arranca el cliente: los workspaces nuevos de Herdr toman esta carpeta.
    if let Some(dir) = cwd.filter(|d| is_dir(d)).or_else(|| dirs_home().map(|h| h.to_string_lossy().into_owned())) {
        cmd.cwd(dir);
    }
    for (key, value) in host_env_overrides() {
        match value {
            Some(v) => cmd.env(key, v),
            None => cmd.env_remove(key),
        }
    }
    // Si la app se lanzo desde un pane de Herdr, el cliente creeria estar anidado en ese
    // pane. La config y el home de Herdr si se respetan.
    for (key, _) in std::env::vars_os() {
        if let Some(k) = key.to_str()
            && k.starts_with("HERDR_")
            && !matches!(k, "HERDR_CONFIG_PATH" | "HERDR_HOME" | "HERDR_BIN")
        {
            cmd.env_remove(k);
        }
    }
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    // Los colores de la app. El tema es de la config del cliente: el servidor y el socket
    // siguen siendo los del usuario.
    if let Some(config) = themed_config() {
        cmd.env("HERDR_CONFIG_PATH", config);
    }

    let mut child = match pair.slave.spawn_command(cmd) {
        Ok(c) => c,
        Err(e) => return Envelope::err(format!("no pude arrancar {}: {e}", herdr.display())),
    };
    // Del lado nuestro el esclavo ya no hace falta; si queda abierto, la lectura no termina
    // nunca cuando el cliente sale.
    drop(pair.slave);

    let (reader, writer) = match (pair.master.try_clone_reader(), pair.master.take_writer()) {
        (Ok(r), Ok(w)) => (r, w),
        (Err(e), _) | (_, Err(e)) => {
            let _ = child.kill();
            return Envelope::err(format!("no pude conectar la terminal: {e}"));
        }
    };

    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let (input, queue) = channel::<Vec<u8>>();
    std::thread::spawn(move || {
        let mut writer = writer;
        for bytes in queue {
            if writer.write_all(&bytes).and_then(|_| writer.flush()).is_err() {
                break;
            }
        }
    });

    // Con ConPTY la salida no termina cuando sale el cliente (ej. `Ctrl+B q`): termina cuando
    // se cierra el pseudoconsole, que es soltar el master. Por eso otro thread espera al
    // proceso y lo suelta; si no, la vista quedaba en blanco y sin el aviso de desenganchado.
    let killer = child.clone_killer();
    let (exited, exit_code) = channel::<u32>();
    let waiter_app = app.clone();
    std::thread::spawn(move || {
        let code = child.wait().map(|s| s.exit_code()).unwrap_or(1);
        let _ = exited.send(code);
        let term = waiter_app.state::<Terminal>();
        let mut slot = term.0.lock().unwrap_or_else(|e| e.into_inner());
        // Se suelta fuera del lock: cerrar el pseudoconsole espera a que se lea lo que quedo.
        let session = if slot.as_ref().is_some_and(|s| s.id == id) { slot.take() } else { None };
        drop(slot);
        drop(session);
    });
    std::thread::spawn(move || {
        let mut reader = reader;
        let mut buf = vec![0u8; 16 * 1024];
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if out.send(InvokeResponseBody::Raw(buf[..n].to_vec())).is_err() {
                        break;
                    }
                }
            }
        }
        let code = exit_code.recv().unwrap_or(1);
        let _ = out.send(InvokeResponseBody::Json(json!({ "exit": code }).to_string()));
    });

    let mut slot = term.0.lock().unwrap_or_else(|e| e.into_inner());
    *slot = Some(Session { id, master: pair.master, input, killer });
    Envelope::ok(json!({ "id": id, "herdr": herdr.to_string_lossy() }))
}

const HERDR_THEME: &str = include_str!("../herdr-theme.toml");

/// Una copia de la config de Herdr del usuario con el tema de la app (`herdr-theme.toml`) al
/// final, para el cliente que se abre en la vista Agentes. No se toca la config del usuario,
/// y si ya eligio un tema (o su propio `HERDR_CONFIG_PATH`) se usa la suya tal cual.
fn themed_config() -> Option<PathBuf> {
    if std::env::var_os("HERDR_CONFIG_PATH").is_some() {
        return None;
    }
    let user = std::fs::read_to_string(user_herdr_config()?).unwrap_or_default();
    if defines_theme(&user) {
        return None;
    }
    let out = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir)
        .join("ldt-ui")
        .join("herdr")
        .join("config.toml");
    let previous = std::fs::read_to_string(&out).unwrap_or_default();
    std::fs::create_dir_all(out.parent()?).ok()?;
    std::fs::write(&out, merge_theme(&user, &previous)).ok()?;
    Some(out)
}

fn user_herdr_config() -> Option<PathBuf> {
    if cfg!(windows) {
        return std::env::var_os("APPDATA").map(|d| PathBuf::from(d).join("herdr").join("config.toml"));
    }
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| dirs_home().map(|h| h.join(".config")))?;
    Some(base.join("herdr").join("config.toml"))
}

/// `previous` es la copia anterior: si Herdr le escribio `onboarding = false` (el usuario
/// termino el primer arranque desde la app) y la config del usuario no lo dice, se conserva,
/// o el onboarding volveria cada vez que se abre la app.
fn merge_theme(user: &str, previous: &str) -> String {
    let mut text = String::new();
    if !has_root_key(user, "onboarding") && previous.lines().any(|l| l.replace(' ', "") == "onboarding=false") {
        text.push_str("onboarding = false\n");
    }
    text.push_str(user);
    text.push_str("\n\n# Agregado por ldt-ui (src-tauri/herdr-theme.toml). Esta copia se regenera\n");
    text.push_str("# cada vez que la app abre Herdr: los cambios van en tu config.toml, no aca.\n");
    text.push_str(HERDR_THEME);
    text
}

fn defines_theme(config: &str) -> bool {
    has_root_key(config, "theme")
        || config.lines().any(|l| {
            let l = l.trim_start().trim_start_matches('[').trim_start();
            l.starts_with("theme") && matches!(l[5..].trim_start().chars().next(), Some(']' | '.'))
        })
}

/// Una clave (o clave con puntos, `theme.name`) antes de la primera tabla.
fn has_root_key(config: &str, key: &str) -> bool {
    for line in config.lines().map(str::trim) {
        if line.starts_with('[') {
            return false;
        }
        if let Some(rest) = line.strip_prefix(key)
            && matches!(rest.trim_start().chars().next(), Some('=' | '.'))
        {
            return true;
        }
    }
    false
}

fn dirs_home() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")).map(PathBuf::from)
}

fn with_session(term: &Terminal, id: u64, f: impl FnOnce(&Session) -> Result<Value, String>) -> Envelope {
    let slot = term.0.lock().unwrap_or_else(|e| e.into_inner());
    match slot.as_ref() {
        Some(s) if s.id == id => Envelope::from(f(s)),
        _ => Envelope::err("la terminal ya no esta abierta"),
    }
}

#[tauri::command]
pub async fn terminal_open(
    app: tauri::AppHandle,
    cols: u16,
    rows: u16,
    cwd: Option<String>,
    on_output: Channel<InvokeResponseBody>,
) -> Envelope {
    blocking(move || open_impl(app, cols, rows, cwd, on_output)).await
}

/// Lo que se tipea. No bloquea: va a la cola del thread escritor.
#[tauri::command]
pub fn terminal_write(term: tauri::State<'_, Terminal>, id: u64, data: String) -> Envelope {
    with_session(&term, id, |s| {
        s.input.send(data.into_bytes()).map(|_| Value::Null).map_err(|_| "la terminal se cerro".into())
    })
}

#[tauri::command]
pub fn terminal_resize(term: tauri::State<'_, Terminal>, id: u64, cols: u16, rows: u16) -> Envelope {
    with_session(&term, id, |s| s.master.resize(size(cols, rows)).map(|_| Value::Null).map_err(|e| e.to_string()))
}

/// Cierra el cliente de Herdr. El servidor y sus agentes siguen.
#[tauri::command]
pub async fn terminal_close(app: tauri::AppHandle, id: u64) -> Envelope {
    use tauri::Manager;
    blocking(move || {
        let term = app.state::<Terminal>();
        let mut slot = term.0.lock().unwrap_or_else(|e| e.into_inner());
        if slot.as_ref().is_some_and(|s| s.id == id)
            && let Some(mut s) = slot.take()
        {
            let _ = s.killer.kill();
        }
        Envelope::ok(Value::Null)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detecta_un_tema_propio() {
        assert!(defines_theme("[theme]\nname = \"nord\"\n"));
        assert!(defines_theme("[ui]\nx = 1\n[theme.custom]\naccent = \"red\"\n"));
        assert!(defines_theme("theme.name = \"nord\"\n"));
        assert!(defines_theme("theme = { name = \"nord\" }\n"));
        assert!(!defines_theme("onboarding = false\n[ui]\ntheme_hint = 1\n"));
        assert!(!defines_theme("[themes_extra]\n"));
        assert!(!defines_theme(""));
    }

    #[test]
    fn la_copia_suma_el_tema_y_conserva_el_onboarding() {
        let merged = merge_theme("", "onboarding = false\n[theme]\n");
        assert!(merged.starts_with("onboarding = false\n"));
        assert!(merged.contains("[theme.custom]"));
        // Si el usuario lo define, manda el suyo.
        let merged = merge_theme("onboarding = true\n", "onboarding = false\n");
        assert!(merged.starts_with("onboarding = true\n"));
        // Una clave dentro de una tabla no es de la raiz.
        assert!(!has_root_key("[ui]\nonboarding = false\n", "onboarding"));
    }
}
