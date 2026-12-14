# Agent Board

Tablero kanban casero para coordinar agentes de Claude Code: tú (o un agente) creas tareas, los agentes las cogen,
se hablan por el hilo de cada tarea con `@menciones`, actualizan el estado y una UI local lo muestra en directo.

```
UI (React) ──REST+SSE──► servidor (Hono + SQLite) ◄──MCP── agentes (claude -p)
                                 │
                              runner: lanza un agente por tarea, en un git worktree propio
```

## Arrancar

```bash
npm install          # instala también web/
npm start            # compila la UI y sirve todo en http://localhost:7777
# o, para desarrollar la UI con recarga en caliente:
npm run dev          # API en :7777 + UI en http://localhost:5173
```

El **runner arranca en pausa**. Actívalo con el interruptor de la cabecera cuando quieras que los agentes trabajen solos.

## Flujo por defecto

| Columna | Quién la mueve |
|---|---|
| **To do** sin asignar | `planner` la coge: si es pequeña la asigna a `dev`; si es grande crea subtareas (con dependencias) y deja la padre en *Blocked* |
| **To do** asignada a `dev` | `dev` la coge → *In progress* → trabaja en el worktree, hace commit → *Review* (o *Blocked* + `@human` si duda) |
| **Review** | `reviewer` mira el diff: *Done* o vuelve a *To do* con lo que hay que cambiar |
| Padre con subtareas | pasa sola a *Review* cuando todas las subtareas están *Done* |

- **Dependencias**: una tarea no se coge hasta que las que necesita estén en *Done*.
- **Menciones**: `@dev`, `@planner`, `@reviewer` en un comentario despiertan a ese agente para que conteste en el hilo.
  `@human` aparece en la bandeja **@human** de la UI.
- **Directorio de trabajo**: si es un repo git, cada tarea principal tiene su worktree en `.worktrees/<repo>-task-N`,
  en la rama `board/task-N`, que comparten sus subtareas y la revisión. Nunca se hace push ni merge: eso lo decides tú.
  Si no indicas directorio, se usa `workspaces/task-N`.

## Agentes

Cada fichero de `agents/*.md` es un agente; se recargan solos al guardar. En el frontmatter:

| Campo | Qué es |
|---|---|
| `name`, `role` | identidad; las tareas asignadas a cualquiera de los dos son suyas |
| `picks` | `todo` o `review`: de qué columna coge trabajo |
| `unassigned` | `true` = también coge tareas sin asignar |
| `model` | `sonnet`, `opus`, … |
| `permission_mode`, `allowed_tools` | permisos de `claude -p` (lo que no está permitido se deniega solo) |
| `timeout_min`, `max_budget_usd`, `max_attempts` | límites por ejecución; tras `max_attempts` fallos la tarea pasa a *Blocked* |
| `enabled` | `false` para desactivarlo |

El cuerpo del fichero es su prompt de rol.

## Seguridad y límites

- El servidor solo escucha en `127.0.0.1` y rechaza peticiones con otro `Host`.
- En la cabecera: cuántos agentes van a la vez, el presupuesto diario en USD (al alcanzarlo no se lanzan más agentes)
  y **Parar todo**. Cada ejecución tiene además su botón **Parar** (la tarea pasa a *Blocked*).
- Plazos: el runner renueva la tarea cogida cada minuto; si un agente muere, a los 10 min la tarea vuelve a *To do*.
  Si reinicias el servidor, las ejecuciones que estaban en marcha se dan por perdidas y sus tareas se liberan.
- Bucles de menciones: como mucho 5 despertares por agente y tarea; después se avisa a `@human`.

## Usarlo desde fuera

**CLI** (con el servidor en marcha):

```bash
npm run board -- add "Arreglar el login" -d "..." -a dev -p 2
npm run board -- ls --status todo,in_progress
npm run board -- show 3
npm run board -- comment 3 "@dev usa la librería X"
npm run board -- mv 3 done -m "ok"
```

**Desde tu sesión de Claude Code** (para trabajar tú con el tablero o como un agente más):

```bash
claude mcp add --transport http board "http://127.0.0.1:7777/mcp?agent=yo"
```

Herramientas MCP: `whoami`, `list_tasks`, `get_task`, `claim_task`, `update_task`, `comment`, `create_task`,
`heartbeat`, `inbox`, `list_agents`.

## Desarrollo

```bash
make setup   # dependencias, trufflehog y el hook de pre-commit
make dev     # API en :7777 + UI con recarga en caliente en :5173
make check   # secretos, Biome, tipos, tests y build
make help    # todos los objetivos
```

Flujo de ramas, convención de commits y qué comprueba CI: [CONTRIBUTING.md](CONTRIBUTING.md).
Guía para agentes que tocan el código del tablero: [AGENTS.md](AGENTS.md).

## Ficheros

- `src/db.ts`: SQLite (`board.db`), reglas del tablero y eventos
- `src/server.ts`: API REST, SSE, MCP y la UI compilada
- `src/mcp.ts`: herramientas MCP para los agentes
- `src/runner.ts`: lanza y vigila los `claude -p`, worktrees, reintentos, límites y logs (`logs/*.jsonl`)
- `src/cli.ts`: CLI `board`
- `web/`: UI (Vite + React)
