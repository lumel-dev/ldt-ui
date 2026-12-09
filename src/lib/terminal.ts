/**
 * La terminal embebida de la vista "Agentes": un cliente de Herdr en un PTY de la app de
 * escritorio (`src-tauri/src/terminal.rs`).
 *
 * Es la excepción a "dos transportes, las mismas operaciones" (ver AGENTS.md): sólo existe
 * en Tauri. Bajo `pnpm dev` en el navegador, `available` es false y la vista lo dice.
 */

import { Channel, invoke, isTauri } from '@tauri-apps/api/core'

interface Envelope<T> {
  ok: boolean
  data: T
  error?: string
}

export class TerminalError extends Error {
  /** Herdr no está instalado (o no se lo encontró). */
  readonly missing: boolean

  constructor(message: string, missing = false) {
    super(message)
    this.missing = missing
  }
}

export interface TerminalSession {
  id: number
  herdr: string
  write: (data: string) => void
  resize: (cols: number, rows: number) => void
  close: () => void
}

export const terminalAvailable = isTauri()

async function call<T>(cmd: string, args: Record<string, unknown>): Promise<T> {
  const res = await invoke<Envelope<T>>(cmd, args)
  if (!res.ok) {
    const missing = Boolean((res.data as { missing?: boolean } | null)?.missing)
    throw new TerminalError(res.error ?? `falló ${cmd}`, missing)
  }
  return res.data
}

/**
 * Abre el cliente de Herdr con el tamaño de la terminal. `onData` recibe la salida en
 * bytes crudos (xterm.js decodifica el UTF-8 partido entre dos mensajes) y `onExit` el
 * código con que salió el cliente (por ejemplo, al desengancharse con `ctrl+b q`).
 */
export async function openTerminal(opts: {
  cols: number
  rows: number
  cwd?: string | null
  onData: (bytes: Uint8Array) => void
  onExit: (code: number) => void
}): Promise<TerminalSession> {
  const onOutput = new Channel<ArrayBuffer | { exit: number }>()
  onOutput.onmessage = (msg) => {
    if (msg instanceof ArrayBuffer) opts.onData(new Uint8Array(msg))
    else if (Array.isArray(msg)) opts.onData(new Uint8Array(msg))
    else opts.onExit(msg.exit)
  }
  const { id, herdr } = await call<{ id: number; herdr: string }>('terminal_open', {
    cols: opts.cols,
    rows: opts.rows,
    cwd: opts.cwd ?? null,
    onOutput,
  })
  // Cada `invoke` es un request aparte y nada garantiza que lleguen en orden: hay uno solo
  // en vuelo, y lo que se tipea mientras tanto se junta y sale en el siguiente.
  let pending = ''
  let inFlight = false
  const flush = async () => {
    if (inFlight || !pending) return
    inFlight = true
    const data = pending
    pending = ''
    try {
      await invoke('terminal_write', { id, data })
    } finally {
      inFlight = false
      void flush()
    }
  }
  return {
    id,
    herdr,
    write: (data) => {
      pending += data
      void flush()
    },
    resize: (cols, rows) => void invoke('terminal_resize', { id, cols, rows }),
    close: () => void invoke('terminal_close', { id }),
  }
}
