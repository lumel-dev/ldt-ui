import { useEffect, useRef, useState, type ReactNode } from 'react'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import '@xterm/xterm/css/xterm.css'
import '@fontsource-variable/geist-mono'
import { PlugIcon, TerminalSquareIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { openTerminal, terminalAvailable, TerminalError, type TerminalSession } from '@/lib/terminal'
import { TERMINAL_FONT, terminalTheme } from '@/lib/terminal-theme'

type State =
  | { kind: 'connecting' }
  | { kind: 'connected' }
  | { kind: 'missing'; message: string }
  | { kind: 'error'; message: string }
  | { kind: 'detached'; code: number }

// Hasta que Geist Mono cargue, la terminal mide con la de respaldo; al cargar se vuelve a medir.
const FONT_SPEC = '13px "Geist Mono Variable"'
const FALLBACK_FONT = TERMINAL_FONT.slice(TERMINAL_FONT.indexOf(',') + 1).trim()

/**
 * Herdr adentro de una terminal. Se monta una vez y queda montada aunque se cambie de
 * pestaña (`active` sólo la muestra u oculta): desmontarla cerraría el cliente de Herdr.
 * `wake` cambia cada vez que se pide la pestaña: si el cliente se cerró (ej. `Ctrl+B q`),
 * ahí se vuelve a enganchar. Cerrarlo estando en la pestaña deja el aviso hasta pedirla de nuevo.
 */
export function AgentsView({ active, wake, cwd }: { active: boolean; wake: number; cwd: string | null }) {
  const hostRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const [state, setState] = useState<State>({ kind: 'connecting' })
  const [attempt, setAttempt] = useState(0)
  const detachedRef = useRef(false)
  useEffect(() => {
    detachedRef.current = state.kind === 'detached'
  }, [state.kind])
  // La carpeta sólo importa al arrancar el cliente; cambiarla no lo reinicia.
  const cwdRef = useRef(cwd)
  // Un archivo soltado sobre la ventana sólo se escribe si la pestaña Agentes está a la vista.
  const activeRef = useRef(active)
  useEffect(() => {
    activeRef.current = active
  }, [active])

  useEffect(() => {
    const host = hostRef.current
    if (!host || !terminalAvailable) return

    const term = new Terminal({
      allowProposedApi: true,
      cursorBlink: true,
      fontFamily: document.fonts.check(FONT_SPEC) ? TERMINAL_FONT : FALLBACK_FONT,
      fontSize: 13,
      lineHeight: 1.1,
      scrollback: 0, // el scrollback es de Herdr, no de esta terminal
      theme: terminalTheme(),
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.loadAddon(new Unicode11Addon())
    term.unicode.activeVersion = '11'
    term.open(host)
    termRef.current = term
    fitRef.current = fit
    if (host.clientWidth > 0) fit.fit()

    let session: TerminalSession | null = null
    let disposed = false
    setState({ kind: 'connecting' })

    if (term.options.fontFamily !== TERMINAL_FONT) {
      void document.fonts.load(FONT_SPEC).then(() => {
        if (disposed) return
        term.options.fontFamily = TERMINAL_FONT
        if (host.clientWidth > 0) fit.fit()
      })
    }
    // Si la app cambia de tema (la clase o el estilo de <html>), la terminal lo sigue.
    const themeWatch = new MutationObserver(() => {
      term.options.theme = terminalTheme()
    })
    themeWatch.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style'] })

    openTerminal({
      cols: term.cols,
      rows: term.rows,
      cwd: cwdRef.current,
      onData: (bytes) => term.write(bytes),
      onExit: (code) => {
        if (!disposed) setState({ kind: 'detached', code })
      },
    })
      .then((s) => {
        if (disposed) {
          s.close()
          return
        }
        session = s
        setState({ kind: 'connected' })
        // Por si la ventana cambió de tamaño mientras arrancaba.
        s.resize(term.cols, term.rows)
        term.focus()
      })
      .catch((e: unknown) => {
        if (disposed) return
        const message = e instanceof Error ? e.message : String(e)
        setState(e instanceof TerminalError && e.missing ? { kind: 'missing', message } : { kind: 'error', message })
      })

    const onInput = term.onData((data) => session?.write(data))

    // Teclas que xterm.js no traduce como las terminales de escritorio:
    // - Shift+Enter: xterm manda el mismo `\r` que Enter, y la app de adentro (Claude Code, por
    //   ejemplo) envía el mensaje. Se manda `ESC CR`, que es lo que configura `/terminal-setup`
    //   de Claude Code en las terminales sin protocolo de teclado: un salto de línea.
    // - Ctrl+V, Ctrl+Shift+V y Shift+Insert: xterm convierte Ctrl+V en el carácter de control
    //   `^V` y cancela el evento, así que el WebView nunca dispara el `paste`. Devolviendo
    //   false, xterm no lo toca, el WebView pega y xterm manda el texto (con bracketed paste si
    //   la app lo pidió).
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.key === 'Enter' && ev.shiftKey && !ev.ctrlKey && !ev.altKey && !ev.metaKey) {
        if (ev.type === 'keydown') {
          ev.preventDefault()
          session?.write('\x1b\r')
        }
        return false
      }
      const pegar =
        (ev.ctrlKey && !ev.altKey && ev.key.toLowerCase() === 'v') ||
        (ev.shiftKey && !ev.ctrlKey && !ev.altKey && ev.key === 'Insert')
      return !pegar
    })

    // Tauri intercepta los archivos que se sueltan sobre la ventana (el WebView no recibe el
    // `drop` de HTML), así que las rutas llegan por este evento. Se pegan como en cualquier
    // terminal: entre comillas si tienen espacios, separadas por espacio.
    let unlistenDrop: (() => void) | null = null
    void getCurrentWebview()
      .onDragDropEvent((event) => {
        if (event.payload.type !== 'drop' || !activeRef.current || !session) return
        const paths = event.payload.paths.map((p) => (/\s/.test(p) ? `"${p}"` : p))
        if (!paths.length) return
        term.paste(`${paths.join(' ')} `)
        term.focus()
      })
      .then((unlisten) => {
        if (disposed) unlisten()
        else unlistenDrop = unlisten
      })
    const onBinary = term.onBinary((data) => session?.write(data))
    const onResize = term.onResize(({ cols, rows }) => session?.resize(cols, rows))

    // Oculta (otra pestaña) mide 0: ahí no se ajusta, o Herdr recibiría una terminal de 0x0.
    const observer = new ResizeObserver(() => {
      if (host.clientWidth > 0 && host.clientHeight > 0) fit.fit()
    })
    observer.observe(host)

    return () => {
      disposed = true
      observer.disconnect()
      themeWatch.disconnect()
      onInput.dispose()
      unlistenDrop?.()
      onBinary.dispose()
      onResize.dispose()
      session?.close()
      term.dispose()
      termRef.current = null
      fitRef.current = null
    }
  }, [attempt])

  // Al pedir la pestaña: volver a enganchar si el cliente se cerró; si no, ajustar al tamaño
  // actual y devolverle el foco.
  useEffect(() => {
    if (!active) return
    const id = requestAnimationFrame(() => {
      if (detachedRef.current) {
        setAttempt((n) => n + 1)
        return
      }
      fitRef.current?.fit()
      termRef.current?.focus()
    })
    return () => cancelAnimationFrame(id)
  }, [active, wake])

  if (!terminalAvailable) {
    return (
      <Notice title="Sólo en la app de escritorio">
        Herdr corre en una terminal de la app (<code className="font-mono">pnpm tauri dev</code>). Desde el navegador
        abrilo en tu terminal con <code className="font-mono">herdr</code>.
      </Notice>
    )
  }

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {/* El click derecho es de Herdr (le llega por el modo mouse de xterm): sin esto, el
          WebView abría además su propio menú encima del de Herdr. */}
      <div
        ref={hostRef}
        className="min-h-0 flex-1 overflow-hidden bg-background p-2"
        onContextMenu={(e) => e.preventDefault()}
      />
      {state.kind === 'missing' && (
        <Overlay>
          <Notice title="No encontré Herdr">
            {state.message}. En Windows: <code className="font-mono">irm https://herdr.dev/install.ps1 | iex</code>, y
            reabrí la app.
          </Notice>
        </Overlay>
      )}
      {state.kind === 'error' && (
        <Overlay>
          <Notice title="No pude abrir Herdr">{state.message}</Notice>
          <Button variant="outline" onClick={() => setAttempt((n) => n + 1)}>
            Reintentar
          </Button>
        </Overlay>
      )}
      {state.kind === 'detached' && (
        <Overlay>
          <Notice title="Te desenganchaste de Herdr">
            Los agentes siguen corriendo en su servidor
            {state.code !== 0 && <> (el cliente salió con código {state.code})</>}.
          </Notice>
          <Button onClick={() => setAttempt((n) => n + 1)}>
            <PlugIcon /> Volver a enganchar
          </Button>
        </Overlay>
      )}
    </div>
  )
}

function Overlay({ children }: { children: ReactNode }) {
  return (
    <div className="absolute inset-0 flex flex-col items-center justify-center gap-4 bg-background/90 backdrop-blur-sm">
      {children}
    </div>
  )
}

function Notice({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex max-w-md flex-col items-center gap-2 p-6 text-center">
      <TerminalSquareIcon className="size-8 text-brand" />
      <h2 className="font-heading text-lg font-semibold">{title}</h2>
      <p className="text-sm text-muted-foreground">{children}</p>
    </div>
  )
}
