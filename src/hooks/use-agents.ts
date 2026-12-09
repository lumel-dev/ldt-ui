import { useCallback, useEffect, useRef, useState } from 'react'
import { isTauri } from '@tauri-apps/api/core'
import { toast } from 'sonner'
import { ldt, type Agent, type AgentsState } from '@/lib/ldt'

// La misma lógica que `dev list`: de cerca mientras algo cambia (un agente trabajando), y si
// no, cada pocos segundos. Con Herdr caído no hay nada que mirar de cerca; con un `ldt` sin
// `agents` (fuera de la rama `feat/herdr`) se deja de preguntar.
const AGENTS_FAST = 1_500
const AGENTS_SLOW = 4_000
const AGENTS_DOWN = 10_000

const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()

/** Los agentes de un proyecto: los que `ldt` ubicó en ese repo (no en uno de adentro o de afuera). */
export function agentsOf(agents: Agent[], root: string): Agent[] {
  const r = norm(root)
  return agents.filter((a) => a.repo && norm(a.repo) === r)
}

/** Necesita a la persona: espera una respuesta, o terminó y nadie lo miró. */
export const needsAttention = (a: Agent) => a.status === 'blocked' || a.status === 'done'

const label = (a: Agent) => a.repo_name ?? a.name ?? a.pane_id

async function systemNotify(title: string, body: string) {
  // El toast alcanza si la persona está mirando la app; si no, que le llegue igual.
  if (!isTauri() || document.hasFocus()) return
  try {
    const n = await import('@tauri-apps/plugin-notification')
    let granted = await n.isPermissionGranted()
    if (!granted) granted = (await n.requestPermission()) === 'granted'
    if (granted) n.sendNotification({ title, body })
  } catch {
    // Sin notificaciones del sistema queda el toast.
  }
}

/**
 * Polling de `ldt agents status` y las acciones sobre agentes. `showAgents` lleva a la
 * pestaña Agentes: enfocar un agente en Herdr sirve de poco si no se lo está viendo.
 */
export function useAgents(showAgents: () => void) {
  const [state, setState] = useState<AgentsState | null>(null)
  // Último estado visto de cada agente, para avisar sólo cuando pasa a `blocked`. La primera
  // foto no avisa: lo que ya estaba bloqueado al abrir la app se ve en las tarjetas.
  const seen = useRef<Map<string, Agent['status']> | null>(null)
  const showRef = useRef(showAgents)
  useEffect(() => {
    showRef.current = showAgents
  }, [showAgents])

  const focus = useCallback(async (agent: Agent) => {
    showRef.current()
    try {
      await ldt.agentsFocus(agent.pane_id)
    } catch (err) {
      toast.error((err as Error).message)
    }
  }, [])

  const refresh = useCallback(async () => {
    let next: AgentsState
    try {
      next = await ldt.agents()
    } catch {
      return // Un tick fallido no merece un toast: el siguiente lo corrige.
    }
    setState(next)
    if (next.kind !== 'ok') return

    const prev = seen.current
    const now = new Map<string, Agent['status']>()
    for (const a of next.agents) {
      const key = a.terminal_id ?? a.pane_id
      now.set(key, a.status)
      if (prev && prev.get(key) !== 'blocked' && a.status === 'blocked') {
        const title = `${label(a)} espera una respuesta`
        // El título del pane suele ser el nombre del agente: sólo suma si dice otra cosa.
        const kind = a.agent ?? 'agente'
        const body = a.title && a.title !== kind && a.title !== a.name ? `${kind} · ${a.title}` : kind
        // Queda hasta que el agente deja de estar bloqueado (abajo se cierra): un aviso que
        // se va solo mientras el agente sigue esperando es un aviso perdido.
        toast.warning(title, {
          id: `blocked:${key}`,
          description: body,
          duration: Infinity,
          action: { label: 'Ver', onClick: () => void focus(a) },
        })
        void systemNotify(title, body)
      }
    }
    if (prev) {
      for (const [key, status] of prev) {
        if (status === 'blocked' && now.get(key) !== 'blocked') toast.dismiss(`blocked:${key}`)
      }
    }
    seen.current = now
  }, [focus])

  const working = state?.kind === 'ok' && state.agents.some((a) => a.status === 'working')
  const every = state?.kind === 'unsupported' ? null : state?.kind === 'down' ? AGENTS_DOWN : working ? AGENTS_FAST : AGENTS_SLOW

  // La primera consulta, agendada: así el doble montaje de StrictMode no pregunta dos veces.
  useEffect(() => {
    const id = setTimeout(refresh, 0)
    return () => clearTimeout(id)
  }, [refresh])

  useEffect(() => {
    if (every === null) return
    const id = setInterval(refresh, every)
    return () => clearInterval(id)
  }, [refresh, every])

  const open = useCallback(
    async (root: string) => {
      showRef.current()
      try {
        // Si arranca preguntando algo (confiar en la carpeta), el aviso de `blocked` sale solo.
        await ldt.agentsOpen(root)
        void refresh()
      } catch (err) {
        toast.error((err as Error).message)
      }
    },
    [refresh],
  )

  return {
    state,
    agents: state?.kind === 'ok' ? state.agents : [],
    available: state?.kind === 'ok',
    open,
    focus,
  }
}
