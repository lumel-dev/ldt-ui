# AGENTS.md

Guía para trabajar **sobre** `ldt-ui`: la UI de escritorio de `ldt` para personas. Para
*usarla*, ver `README.md`.

## Qué es

Un panel que lista los proyectos de una carpeta de trabajo y los levanta, para, abre y
muestra sus logs. **No sabe hacer nada de eso por sí mismo**: todo lo hace
[`ldt`](https://github.com/lumel-dev/ldt) y la UI lo invoca con `--json`.

```
src/lib/ldt.ts             cliente tipado de ldt (contrato --json v1) y sus dos transportes
src/lib/prefs.ts           preferencias humanas: carpeta, favoritos, uso reciente
src/hooks/use-workspace.ts scan + polling de `dev list`, estado de cada proyecto, acciones
src/hooks/use-agents.ts    polling de `ldt agents status`, avisos de bloqueado, abrir y enfocar agentes
src/components/            tarjeta de proyecto, panel de logs; ui/ es shadcn (Base UI)
bridge/vite-plugin-ldt.ts  puente de desarrollo: las operaciones en /__ldt/* bajo `pnpm dev`
src-tauri/src/lib.rs       app de escritorio: las mismas operaciones como comandos de Tauri
src-tauri/src/terminal.rs  la terminal de la pestaña Agentes: un PTY con el cliente de Herdr
src/lib/terminal.ts        su cliente en el frontend; src/components/agents-view.tsx, la vista
```

## Reglas

**La lógica va en `ldt`, no acá.** Detectar un stack, elegir un puerto, saber si un proceso
es nuestro, matar un árbol de procesos: todo eso ya lo resuelve `ldt` y lo usan también los
agentes. Si la UI necesita algo que `ldt` no da, se agrega a `ldt` y se consume por
`--json`. Acá sólo vive lo que es de una persona:
favoritos, orden, carpeta de trabajo.

**El contrato es `--json` v1.** Los tipos de `src/lib/ldt.ts` lo reflejan y `checkVersion`
corta si `ldt` responde con otra versión. Las reglas del contrato están en el `AGENTS.md`
de `ldt`, sección "El contrato de `--json`".

**Dos transportes, las mismas operaciones.** `scan`, `list`, `start`, `stop`, `readLog`,
`open`, con los mismos argumentos en el puente de Vite y en los comandos de Tauri.
`src/lib/ldt.ts` elige con `isTauri()`; en Rust los nombres van en snake_case (`readLog`
→ `read_log`) y el transporte los convierte. Una operación nueva se agrega en los dos lados
o en ninguno.

**La pestaña Agentes es la excepción: sólo existe en la app de escritorio.** Es una terminal
(xterm.js) con el cliente de [Herdr](https://herdr.dev) corriendo en un PTY de Tauri
(`portable-pty`, ConPTY en Windows). No tiene equivalente en el puente de Vite, a propósito:
llevarla a `pnpm dev` pedía un WebSocket y `node-pty` (un módulo nativo más) para algo que desde el
navegador se resuelve abriendo `herdr` en una terminal. Bajo `pnpm dev` la pestaña lo dice. Lo que
no es terminal (estado de los agentes, abrir un agente en un repo) **no** entra en esta excepción:
va por `ldt agents --json` y por los dos transportes, como todo lo demás.

- **Herdr no se modifica: la app es un cliente más.** Su servidor tiene los agentes y las sesiones.
  Cerrar la app o la pestaña mata el **cliente** (`RunEvent::Exit` y `terminal_close`), nunca el
  servidor: los agentes siguen y al volver se reengancha la misma sesión (la `default`, la misma
  que abre `herdr` en cualquier terminal). Nunca `herdr server stop` desde la app.
- **En Windows se usa la ConPTY que trae Herdr, no la del sistema.** La de Windows 10 no le pasa a
  la terminal los pedidos de modo mouse de la app de adentro: Herdr arrancaba, pero no andaba ni
  un click. `portable-pty` carga `conpty.dll` por nombre, así que `preload_herdr_conpty` carga
  antes la de la instalación de Herdr (`<release>/conpty/conpty.dll`, con `OpenConsole.exe` en
  `conpty/<arch>/`) y Windows le devuelve ese módulo. Sin `\\?\` en la ruta: conpty.dll arma con
  ella la de `OpenConsole.exe`. Si se ve Herdr sin mouse, mirar qué `conpty.dll` cargó el proceso.
- **Una sola terminal, montada una vez.** La vista se monta la primera vez que se abre la pestaña
  y después sólo se oculta: desmontarla cerraría el cliente. Abrir otra (reload del WebView, el
  doble montaje de `StrictMode`) cierra la anterior en Rust; cada sesión tiene un `id` y los
  comandos de una vieja no tocan la nueva.
- **La entrada va en orden.** Cada `invoke` es un request aparte y nada garantiza que lleguen en
  orden: el frontend tiene uno solo en vuelo y junta lo que se tipea mientras tanto, y en Rust
  un único thread escritor con una cola escribe en el PTY. La salida va en bytes crudos por un
  `Channel` de Tauri; xterm.js decodifica el UTF-8 partido entre mensajes.
- **Que el cliente salga no corta la salida del PTY en Windows.** Con ConPTY, la lectura no llega a
  fin de archivo hasta que se cierra el pseudoconsole (soltar el `master`). Por eso un thread
  espera al proceso y suelta la sesión, y recién ahí el lector termina y manda `{"exit": code}`.
  Sin eso, `Ctrl+B q` dejaba la vista en blanco, sin el aviso de desenganchado.
- **La pestaña se vuelve a enganchar al pedirla.** `App` sube `wake` cada vez que se muestra
  Agentes (el botón, "Ver", "Abrir agente"). Si el cliente se había cerrado, la vista lo vuelve a
  abrir. Cerrarlo estando en la pestaña deja el aviso con "Volver a enganchar", para no
  reabrirlo apenas se cierra.
- **xterm.js no se comporta como una terminal de escritorio con el teclado ni al soltar archivos.**
  Manda el mismo `\r` para Enter y Shift+Enter (se traduce a `ESC CR`, el salto de línea de Claude
  Code), y convierte Ctrl+V en `^V` cancelando el evento, así que el `paste` del WebView nunca
  llegaba (el handler de teclas le devuelve false a Ctrl+V, Ctrl+Shift+V y Shift+Insert). Los
  archivos soltados sobre la ventana no llegan como `drop` de HTML: Tauri los intercepta
  (`dragDropEnabled`, prendido por defecto) y las rutas se pegan desde `onDragDropEvent`.
- Oculta, la terminal mide 0: el `ResizeObserver` no ajusta ahí, o Herdr recibiría un 0x0.
- Al cliente se le sacan las variables `HERDR_*` (menos config, home y bin): si la app se lanzó
  desde un pane de Herdr, se creería anidado en ese pane. Y pasa por `host_env_overrides`, lo mismo
  que `host_env` para los `Command`.
- `herdr` se busca en `HERDR_BIN`, el PATH, `%LOCALAPPDATA%\Programs\Herdr\bin` y `~/.local/bin`
  (una app GUI hereda el PATH del Explorer o del launcher, que puede no tenerlo).
- **En Linux y macOS** el PTY es el nativo (no hay ConPTY que precargar), la config del usuario
  se lee de `$XDG_CONFIG_HOME/herdr` o `~/.config/herdr`, y lo del onboarding y el tema vale igual.
- **El tema de Herdr va en una copia de la config, no en la del usuario.** El tema es de la config
  del **cliente**, así que `themed_config` (en `terminal.rs`) escribe
  `%LOCALAPPDATA%\ldt-ui\herdr\config.toml`
  (en Linux y macOS, `<tmp>/ldt-ui/herdr/config.toml`). Esa copia lleva la config del usuario y,
  al final, `src-tauri/herdr-theme.toml`, y se le pasa sólo a nuestro cliente por
  `HERDR_CONFIG_PATH`. El socket no depende de esa variable: el cliente se sigue enganchando al
  servidor de siempre. Si el usuario ya tiene un `[theme]` o su propio `HERDR_CONFIG_PATH`, no se
  agrega nada. Que Herdr le escriba `onboarding = false` a la copia se conserva al regenerarla, o
  el onboarding volvería en cada arranque. Si el cliente levanta el servidor, el servidor también
  lee la copia, con la config del usuario como estaba al abrir la app.
- **La paleta de la terminal vive en tres lugares**: `src/index.css` (de ahí `terminalTheme` lee
  fondo, texto y cursor), los ANSI de `src/lib/terminal-theme.ts` y `herdr-theme.toml`. Los colores
  de estado son los -400 de Tailwind de las tarjetas. Si se cambia uno, se cambian los tres.
- **Geist Mono puede no estar cargada cuando xterm mide.** xterm mide la celda al abrir, así que
  arranca con la fuente de respaldo y cambia a Geist Mono cuando `document.fonts.load` termina.
  Si arrancara directo con Geist Mono, las celdas quedarían mal medidas.
- Los bordes, el sidebar y los menús los dibuja Herdr con sus tokens (`[theme.custom]`), no con
  CSS. No hay más tokens que los de su referencia de config, y el tema de la app es sólo oscuro,
  así que no se usa `auto_switch`.

**El estado de los agentes sí va por los dos transportes.** `agents` (`ldt agents status`),
`agentsOpen` y `agentsFocus` existen en el puente y en Tauri como cualquier otra operación; la
excepción es sólo la terminal. Las decisiones:

- **Un Herdr caído es un estado, no un error.** `ldt agents status` sale con código 1 pero manda
  el JSON con `error.code`; `ldt.agents()` no tira y devuelve `ok` / `down` / `unsupported`.
  `unsupported` es un `ldt` sin el grupo `agents` (argparse: "invalid choice"): ahí se deja de
  preguntar y la UI no muestra nada de agentes. Con `down`, tampoco: ni línea ni botón.
- **Polling con la lógica de `dev list`:** cada 1,5 s si algún agente está `working`, cada 4 s si
  no, cada 10 s con Herdr caído. Cada tick es un python y dos `herdr`: no bajarlo más.
- **Un agente es de un proyecto si `ldt` lo ubicó en ese repo** (`agent.repo` igual a `root`), no
  por prefijo de ruta: con prefijo, un agente en un repo de adentro de otro se contaba en los dos.
- **El aviso de bloqueado queda hasta que el agente deja de estarlo** (`duration: Infinity`, id
  `blocked:<terminal>`, se cierra solo en el tick que lo ve salir de `blocked`). Con 20 s se iba
  mientras el agente seguía esperando. La primera foto no avisa: lo que ya estaba bloqueado al
  abrir la app se ve en las tarjetas y en "Necesitan atención" (blocked y done).
- **Notificación del sistema sólo sin foco** (`tauri-plugin-notification`): con la app a la vista
  alcanza el toast. En `tauri dev` Windows la muestra como "Windows PowerShell" (la app no está
  instalada); en el build, con su nombre. El plugin no avisa del clic en escritorio: el "Ver" es
  del toast.
- **"Ver" y "Abrir agente" primero muestran la pestaña Agentes y después enfocan en Herdr**
  (`ldt agents focus <pane>` / `open <repo>`): el cliente embebido sigue el foco del servidor.
- Con un `ldt` sin `ldt agents` ("invalid choice"), el estado queda `unsupported`: la app no
  muestra agentes y deja de preguntar, sin error.
- `pnpm tauri add <plugin>` corre `cargo fmt` sobre todo `src-tauri`, y este repo no usa rustfmt:
  deshacer ese formato antes de commitear y dejar sólo la línea del `.plugin(...)`.

**El puente ejecuta comandos en la máquina.** Por eso sólo acepta operaciones conocidas y
arma el argv él mismo (nunca lo recibe del cliente), rechaza requests cuyo `Host` u
`Origin` no sea localhost (DNS rebinding, CSRF), y `readLog` sólo lee `.log` dentro de un
`logs/`. Existe sólo en `pnpm dev` (`apply: 'serve'`). Los comandos de Tauri respetan lo
mismo (menos Host/Origin, que ahí no aplica: sólo los llama el WebView de la app).

**`port_owner` es una foto; los procesos, no.** El scan cuesta un par de segundos (git en
cada repo) y corre cada 30 s; `dev list` corre cada 1–4 s. `statusOf` cruza las dos cosas:
un `port_owner` cuyo pid es de un server de `ldt` vivo se muestra con su nombre, y uno que
era de `ldt` y ya no está se ignora (quedó viejo). Después de parar o de que un server
quede listo se vuelve a escanear.

**Nada de trabajo en el hilo de la UI.** Los comandos de Tauri son `async` y todo lo que
lanza un proceso o lee disco va por `spawn_blocking`: un `ldt scan` tarda un par de
segundos y congelaría la ventana. Cada invocación de python va con `CREATE_NO_WINDOW`: la
app es GUI y sin eso cada `dev list` haría parpadear una consola.

**Windows es el entorno real.** Abrir una URL va por `rundll32 url.dll,FileProtocolHandler`
y la terminal por `cmd /c start cmd.exe` con la carpeta como `cwd`: nada que tenga que
citarse para el parser de `cmd`, donde un `&` de una query string corta el comando. VS Code
igual: `code` es un `.cmd`, así que va `cmd /c code .` con la carpeta como `cwd`.

**Linux y macOS también, y con sus propios bordes.** Todo lo que depende del sistema está
en `open_impl` / `openTarget` y en el arranque de `run`:

- Una app GUI no hereda el PATH de la shell: en macOS, abierta desde el Finder o el Dock,
  recibe el de launchd (`/usr/bin:/bin:/usr/sbin:/sbin`), y muchos lanzadores de Linux
  tampoco leen el `.bashrc`. Sin eso no aparecen `ldt` ni el `node` / `pnpm` con que `ldt`
  levanta los proyectos. `adopt_login_path` le pide el PATH a la shell de login
  (`$SHELL -ilc`, con 3 s de tope por si un rc se cuelga) y suma `~/.local/bin`.
- El `install.sh` de `ldt` deja un symlink en `~/.local/bin/ldt`: `ldt.py` se busca al
  lado del archivo real, no del link.
- Linux no tiene una terminal por defecto (`x-terminal-emulator` es de Debian/Ubuntu): se
  prueba `$TERMINAL` y después una lista de las comunes.
- En macOS `code` existe sólo si se lo instaló desde VS Code; si no, `open -a`.
- El `AppRun` del AppImage apunta `PYTHONHOME`, `PYTHONPATH`, `LD_LIBRARY_PATH`, `GTK_*`...
  adentro de sí mismo. La app las necesita, pero un hijo no: con ese `PYTHONHOME` el
  `python3` del sistema ni arranca y `ldt` no respondía. Todo lo que se lanza pasa por
  `host_env`, que les saca lo que cae en el AppImage. Un `Command` nuevo va por ahí.
- macOS va con firma ad-hoc (`signingIdentity: "-"`): sin ninguna firma un binario no
  abre en Apple Silicon. No es una firma de desarrollador, así que Gatekeeper pide
  confirmar la primera vez.

## Versiones

`version` va igual en `tauri.conf.json`, `Cargo.toml` y `package.json`. Un tag `v<versión>`
dispara `.github/workflows/release.yml`, que arma los instaladores de Windows, Linux
(Ubuntu 22.04, por la glibc) y macOS (universal) en una release **borrador**: se revisa y
se publica a mano. Si el workflow llega en el mismo push que el tag y no arranca,
`gh workflow run release.yml --ref v<versión>` lo lanza igual.

## CI y Dependabot

`.github/workflows/ci.yml` corre en cada PR: lint, build y `check:tauri`, sin compilar Rust (eso
lo hace `release.yml` con un tag). Dependabot sube npm cada semana; del Rust de Tauri y de las
actions llegan sólo los security updates.

## Desarrollo

```bash
pnpm install
ldt dev start                          # sólo la UI en el navegador, con el puente de Vite
ldt browser check http://localhost:5173/
pnpm tauri dev                         # la app de escritorio (levanta su propio Vite)
pnpm tauri build                       # instaladores en src-tauri/target/release/bundle
```

`ldt` se encuentra por el PATH (`<repo>/bin/ldt` → `<repo>/ldt.py`), o con `LDT_PY`.
`LDT_PYTHON` cambia el intérprete. Para compilar hace falta Rust y, en Windows, las MSVC
Build Tools con "Desarrollo para el escritorio con C++" (el `link.exe` y el Windows SDK).

**Los crates de Tauri y sus paquetes de npm van en la misma minor** (`tauri` con
`@tauri-apps/api`, `tauri-plugin-x` con `@tauri-apps/plugin-x`). `tauri build` corta si no,
pero `tauri dev` no lo revisa, y Dependabot sube cargo y npm por separado: el desfase se ve
recién al armar el release. Al subir uno de los dos lados, subir el otro en el mismo PR.

Un cambio de UI no está verificado hasta verlo andando, incluido el ciclo levantar → listo
→ logs → parar. En el navegador: `ldt browser check` + `ldt browser errors`. En la app de
escritorio, `ldt browser` no llega a la ventana: se la arranca con
`WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9333` y se la maneja con
Playwright por `connect_over_cdp("http://127.0.0.1:9333")`. La CSP de `tauri.conf.json`
sólo rige en el build de release (`pnpm tauri build --no-bundle`): un cambio que cargue
algo de afuera se prueba ahí, no en `tauri dev`.

`src/components/ui/` sale de shadcn, pero `cn` va con `clsx` + `tailwind-merge` en
`src/lib/utils.ts`: el CLI actual de shadcn genera `import { cn } from "cn"`, un paquete de
npm sin repositorio declarado. Al agregar un componente, cambiar ese import.
