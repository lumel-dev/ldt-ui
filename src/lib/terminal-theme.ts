import type { ITheme } from '@xterm/xterm'

/** La tipografía de la terminal: Geist Mono, la pareja de Geist; el resto cubre los glifos que le falten. */
export const TERMINAL_FONT =
  '"Geist Mono Variable", "Cascadia Mono", "Cascadia Code", Consolas, "SF Mono", Menlo, "DejaVu Sans Mono", monospace'

// Los 16 colores ANSI: los -400 de Tailwind (los -300 en los brillantes), los mismos que usan
// las tarjetas para el estado de los agentes y que src-tauri/herdr-theme.toml le pasa a Herdr.
const ANSI = {
  black: '#1e1e2a',
  red: '#f87171',
  green: '#34d399',
  yellow: '#fbbf24',
  blue: '#818cf8',
  magenta: '#c084fc',
  cyan: '#38bdf8',
  white: '#c4c4d4',
  brightBlack: '#5c5c70',
  brightRed: '#fca5a5',
  brightGreen: '#6ee7b7',
  brightYellow: '#fcd34d',
  brightBlue: '#a5b4fc',
  brightMagenta: '#d8b4fe',
  brightCyan: '#7dd3fc',
  brightWhite: '#f0f0f8',
} satisfies ITheme

function cssVar(name: string, fallback: string) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback
}

/** El tema de xterm, leído de las variables de src/index.css: si la paleta cambia, la terminal la sigue. */
export function terminalTheme(): ITheme {
  const background = cssVar('--background', '#0d0d14')
  return {
    ...ANSI,
    background,
    foreground: cssVar('--foreground', '#f0f0f8'),
    cursor: cssVar('--brand', '#818cf8'),
    cursorAccent: background,
    // El mismo índigo que ::selection en index.css.
    selectionBackground: 'rgba(129, 140, 248, 0.35)',
  }
}
