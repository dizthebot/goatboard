import { createContext, type ReactNode, useContext, useEffect, useMemo, useState } from "react";
import type { BoardNotification, DiffFile, NotifyKind, PrMode, Run, Status } from "./api.ts";

export type Lang = "es" | "en";
export type ThemePref = "system" | "light" | "dark";

const es = {
  status: {
    backlog: "Backlog",
    todo: "Por hacer",
    in_progress: "En curso",
    review: "Revisión",
    blocked: "Bloqueada",
    done: "Hecha",
  } as Record<Status, string>,
  statusHint: {
    backlog: "Ideas aún sin preparar",
    todo: "Listas para que un agente las coja",
    in_progress: "Un agente está trabajando",
    review: "Esperando al reviewer",
    blocked: "Necesitan algo (a menudo, a ti)",
    done: "Terminadas y aprobadas",
  } as Record<Status, string>,
  runKind: { work: "trabajo", review: "revisión", mention: "respuesta" } as Record<Run["kind"], string>,
  runStatus: { running: "en marcha", done: "ok", failed: "falló", killed: "parado", timeout: "tiempo agotado" } as Record<Run["status"], string>,

  ago: (s: string) => `hace ${s}`,
  you: "Tú",
  youObj: "ti",

  // header
  search: "Buscar tareas o agentes…",
  connOn: "Conectado en directo",
  connOff: "Sin conexión con el servidor",
  runnerTitle: "Cuando está activo, los agentes cogen tareas solos",
  agentsWorking: "Agentes trabajando",
  agentsPaused: "Agentes en pausa",
  nRunning: (n: number) => `${n} en marcha`,
  waitingTasks: "esperando tareas",
  enableToStart: "actívalo para empezar",
  concurrencyTitle:
    "Cuántos agentes pueden trabajar a la vez (hasta 32). Cada uno es un proceso con sus tests y servidores, y comparten los límites de tu cuenta: sube poco a poco.",
  atOnce: "A la vez",
  budgetTitle: "Gasto de hoy frente al presupuesto diario (USD)",
  spentOf: (spent: string) => `Hoy $${spent} de $`,
  stopAll: "Parar todo",
  confirmStopAll: (n: number) => `¿Parar los ${n} agentes en marcha y pausar el runner?`,
  mentionsTitle: "Te han mencionado",
  activity: "Actividad",
  newTask: "Nueva tarea",
  shortcut: (k: string) => `Atajo: ${k}`,
  theme: { system: "Tema del sistema", light: "Tema claro", dark: "Tema oscuro" } as Record<ThemePref, string>,
  language: "Idioma",

  // agents
  respondingIn: "respondiendo en",
  reviewing: "revisando",
  workingOn: "trabajando en",
  disabled: "deshabilitado",
  reviewsColumn: "revisa la columna Revisión",
  plansUnassigned: "planifica tareas sin asignar",
  freeSeen: (ago: string) => `libre · visto ${ago}`,
  agentTip: (file: string, picks: string, unassigned: boolean, model: string | undefined, seen: string) =>
    `${file}\ncoge de: ${picks}${unassigned ? " (+ sin asignar)" : ""}\nmodelo: ${model ?? "por defecto"}\nvisto hace ${seen}`,
  externalAgentTip: (seen: string) => `agente externo (vía MCP/CLI)\nvisto hace ${seen}`,

  // board & cards
  newTaskIn: (col: string) => `Nueva tarea en ${col}`,
  subtasksDone: (d: number, t: number) => `${d} de ${t} subtareas hechas`,
  priorityN: (p: number) => `Prioridad P${p}`,
  failedAttempts: (n: number) => `${n} intento(s) fallido(s)`,
  agentWorking: (a: string) => `${a} trabajando`,
  claimedBy: (a: string) => `Cogida por ${a}`,
  unassignedTip: "Sin asignar: la coge el planner",

  // activity
  ev: {
    created: (title: string) => `creó «${title}»`,
    movedTo: (col: string) => `movió a ${col}`,
    edited: "editó la tarea",
    deleted: "borró la tarea",
    claimed: "cogió la tarea",
    released: (col: string) => `soltó la tarea → ${col}`,
    leaseExpired: "plazo caducado",
    handled: "marcada como atendida",
    pr: "abrió la pull request",
    merge: (s: string | null): string =>
      s === "requested" ? "pidió un merge" : s === "approved" ? "aprobó el merge" : s === "merged" ? "mergeó la pull request" : "canceló el merge",
    commented: (body: string) => `comentó: ${body}`,
    started: (kind: Run["kind"]) => `empezó a ${kind === "review" ? "revisar" : kind === "mention" ? "responder" : "trabajar"}`,
    ended: (status: string, cost: string) => `terminó (${status})${cost}`,
    settings: "cambió la configuración",
    budget: (spent: string) => `presupuesto diario alcanzado ($${spent})`,
    imported: (n: number, total: number) => `importó un informe: ${n} tareas nuevas de ${total} hallazgos`,
    dismissed: (why: string) => `descartó el hallazgo: ${why}`,
    restored: "restauró el hallazgo",
  },
  security: "Seguridad",
  openFindings: "Abiertos",
  overdueN: (n: number) => `${n} fuera de plazo`,
  overdueTip: "Abiertos más tiempo del que permite su severidad: crítica 7 días, alta 30, media 90, baja 180",
  meanFix: (d: number | null) => (d == null ? "Sin arreglos aún" : `${d} días de media para arreglar`),
  fixedVerified: (fixed: number, verified: number) => `${fixed + verified} arreglados, ${verified} verificados`,
  exportAudit: "Exportar auditoría",
  exportAuditTip: "Todo lo que registró el tablero y cada herramienta que usó cada agente, en JSON lines (para un SIEM o como evidencia)",
  securityGate: "Doble llave",
  securityGateTitle: "Dos aprobaciones de revisores distintos para ramas que tocan ficheros sensibles",
  on: "Sí",
  off: "No",
  securityGateHint: (on: boolean): string =>
    on
      ? "Una rama que toca auth, secretos, CI, contenedores, IaC o dependencias necesita la revisión normal y una de seguridad (el agente de revisión de seguridad o tú)."
      : "Apagada: una revisión basta, como siempre.",
  sensitivePaths: "Rutas sensibles",
  sensitivePathsHint: "Un glob por línea, en minúsculas.",
  changes: "Cambios",
  changesSummary: (files: number) => `${files} ${files === 1 ? "fichero" : "ficheros"}`,
  changesRange: (branch: string, base: string) => `${branch} frente a ${base}`,
  changesOfTree: (root: number) => `Los cambios son de la rama de #${root}, la tarea principal.`,
  changesMerge: (sha: string) => `Se muestra el commit revisado, el que se mergearía (${sha}).`,
  changesMoved: (sha: string) => `La rama ha cambiado desde la revisión (ahora ${sha}): el tablero no la mergeará y la tarea volverá a revisión.`,
  changesUncommitted: (n: number) => `${n} ${n === 1 ? "cambio sin commitear" : "cambios sin commitear"} en el worktree, que no se muestran.`,
  changesTruncated: (max: number) => `Hay más de ${max} ficheros: solo se listan los primeros.`,
  changesNone: "La rama aún no cambia nada.",
  sensitive: "sensible",
  sensitiveTitle: "Coincide con las rutas sensibles del gate de seguridad",
  expandAll: "Abrir todo",
  collapseAll: "Cerrar todo",
  refresh: "Actualizar",
  fileStatus: {
    added: "Nuevo",
    deleted: "Borrado",
    modified: "Modificado",
    renamed: "Renombrado",
    copied: "Copiado",
    type_changed: "Cambia de tipo",
  } as Record<DiffFile["status"], string>,
  omitted: {
    binary: "Fichero binario: no se muestra.",
    large: "Demasiado grande para mostrarlo aquí.",
    budget: "No se muestra: el diff entero es demasiado grande.",
    submodule: "Submódulo: cambia el commit al que apunta.",
  } as Record<NonNullable<DiffFile["omitted"]>, string>,
  modeNote: { symlink: "enlace simbólico", submodule: "submódulo", executable: "ejecutable" } as Record<string, string>,
  noTextChanges: "Sin cambios de contenido.",
  notifications: "Avisos",
  browserNotify: "En este navegador",
  browserNotifyHint: (state: "on" | "off" | "denied" | "unsupported") =>
    ({
      on: "Te avisa con una notificación del sistema cuando el tablero está en segundo plano.",
      off: "Actívalo para enterarte sin tener el tablero delante.",
      denied: "El navegador bloquea las notificaciones de este sitio: permítelas en los ajustes del sitio.",
      unsupported: "Este navegador no admite notificaciones.",
    })[state],
  notifyWhen: "Avisar cuando",
  notifyKind: {
    needs_you: "Un agente te necesita",
    merge_approval: "Un merge espera tu aprobación",
    blocked: "Una tarea se queda bloqueada",
    budget: "Se gasta el presupuesto diario",
  } as Record<NotifyKind, string>,
  webhook: "Webhook",
  webhookHint:
    "Slack, Discord o cualquier URL que acepte JSON. Recibe el número, el título y un enlace a la tarea, nada más. La URL se guarda en este equipo y no se vuelve a mostrar entera.",
  webhookSet: (where: string, format: string) => `Enviando a ${where} (${format})`,
  remove: "Quitar",
  sendTest: "Enviar prueba",
  lastDelivery: (ok: boolean, error?: string) => (ok ? "Último envío: correcto" : `Último envío: falló (${error ?? "error"})`),
  testSent: (webhook: boolean): string => (webhook ? "Prueba enviada." : "Prueba enviada al navegador (no hay webhook)."),
  notifyTitle: {
    needs_you: "Te necesitan",
    merge_approval: "Merge pendiente de tu aprobación",
    blocked: "Tarea bloqueada",
    budget: "Presupuesto diario gastado",
    test: "GoatBoard",
  } as Record<BoardNotification["kind"], string>,
  notifyBody: (n: BoardNotification) =>
    n.kind === "test"
      ? "Los avisos funcionan."
      : n.kind === "budget" && n.engine
        ? `${n.engine} llegó a su límite de tokens (${n.used} de ${n.limit}): sus agentes no empiezan nada más hoy.`
        : n.kind === "budget"
          ? `$${n.spent?.toFixed(2)} de $${n.budget?.toFixed(2)}: los agentes no empiezan nada más hoy.`
          : n.kind === "needs_you"
            ? `${n.actor} en #${n.task_id}: ${n.title ?? ""}`
            : n.kind === "blocked"
              ? `#${n.task_id} ${n.title ?? ""}: ${n.actor === "system" ? "se agotaron los intentos" : n.actor}`
              : `#${n.task_id} ${n.title ?? ""}`,
  gateLabel: "Doble llave",
  gateFiles: (files: string, more: number) => `Toca ${files}${more ? ` y ${more} más` : ""}`,
  gateKeys: (review: string | null, security: string | null) =>
    [review ? `revisión: ${review}` : "falta la revisión", security ? `seguridad: ${security}` : "falta la de seguridad"].join(" · "),
  approveSecurity: "Aprobar seguridad",
  approveSecurityTip: "Tu llave de seguridad: con la revisión ya hecha, la tarea pasa a Hecho",
  verified: "Verificado por reescaneo",
  verifiedN: (n: number) => `${n} ${n === 1 ? "arreglo verificado" : "arreglos verificados"}`,
  goneHint: "El último escaneo ya no lo reporta",
  severity: { critical: "Crítica", high: "Alta", medium: "Media", low: "Baja", info: "Info" } as Record<string, string>,
  findingLabel: "Hallazgo",
  whereLabel: "Dónde",
  seenLabel: "Visto",
  seenText: (first: string, last: string, n: number) => `primera vez hace ${first} · última hace ${last} · ${n} ${n === 1 ? "escaneo" : "escaneos"}`,
  dismiss: "Descartar",
  dismissTip: "Un falso positivo o un riesgo aceptado: la tarea pasa a Hecho y los próximos escaneos no la reabren",
  dismissWhy: "¿Por qué? Falso positivo, riesgo aceptado…",
  dismissedBy: (who: string, why: string) => `Descartado por ${who}: ${why}`,
  restore: "Restaurar",
  importReport: "Importar informe de escaneo",
  importHint:
    "SARIF (Semgrep, CodeQL, Trivy, Checkov, gitleaks, Bandit…), JSON de trufflehog, JSON OCSF de Prowler o JSON lines de Nuclei. El formato se detecta solo.",
  reportFile: "Informe",
  readyForAgents: "Listas para los agentes (Por hacer)",
  readyHint: "Sin marcar, los hallazgos esperan en Backlog hasta que los muevas: nada se ejecuta (ni cuesta) por sorpresa.",
  minSeverity: "Desde",
  importBtn: "Importar",
  importDone: (created: number, reopened: number, updated: number, skipped: number, muted: number) =>
    [
      `${created} ${created === 1 ? "tarea nueva" : "tareas nuevas"}`,
      reopened && `${reopened} reabiertas`,
      updated && `${updated} ya en el tablero`,
      skipped && `${skipped} omitidas`,
      muted && `${muted} silenciadas en el escáner`,
    ]
      .filter(Boolean)
      .join(" · "),
  showFindings: "Ver hallazgos",
  noFindings: "Aún no hay hallazgos de seguridad.",
  noFindingsHint: "Importa el informe de un escáner y cada hallazgo se convierte en una tarea.",
  nothingYet: "Todavía no ha pasado nada.",
  inboxEmpty: "Nada pendiente. Los agentes escriben @human cuando necesitan algo de ti.",

  // task panel
  taskMissing: (id: number) => `La tarea #${id} no existe.`,
  edit: "Editar",
  delete: "Borrar",
  close: "Cerrar (Esc)",
  confirmDelete: (id: number, title: string, subs: boolean) => `¿Borrar #${id} «${title}»${subs ? " y sus subtareas" : ""}?`,
  subtaskOf: (id: number, title: string) => `Subtarea de #${id} ${title}`,
  cancel: "Cancelar",
  save: "Guardar",
  description: "Descripción",
  workdirPlaceholder: "Directorio de trabajo (repo), p. ej. ~/code/my-repo",
  addDescription: "+ Añadir descripción",
  assignedTo: "Asignada a",
  unassignedPlanner: "Sin asignar (planner)",
  priority: "Prioridad",
  priorityOpt: (p: number) => ["Sin prioridad", "Baja", "Media", "Urgente"][p] ?? `P${p}`,
  type_: "Tipo",
  taskType: { task: "Tarea", feature: "Funcionalidad", bug: "Bug", epic: "Épica" } as Record<string, string>,
  newOfType: (type: string) => `Nueva ${type.toLowerCase()}`,
  markHandled: "Atendido",
  markHandledTip: "Quitar de Te necesitan hasta que alguien te vuelva a mencionar",
  epicHint: "Las subtareas son el trabajo: la épica pasa a revisión cuando todas están hechas.",
  claimedByLabel: "Cogida por",
  until: (time: string) => `hasta ${time}`,
  directory: "Directorio",
  tempFolder: "carpeta temporal",
  dependsOn: "Depende de",
  waitingN: (n: number) => `esperando ${n}`,
  created: "Creada",
  createdBy: (who: string, ago: string, attempts: number) => `por ${who}, hace ${ago}${attempts > 0 ? ` · ${attempts} intento(s) fallido(s)` : ""}`,
  subtasks: "Subtareas",
  add: "Añadir",
  runs: "Ejecuciones",
  totalCost: (c: string) => `$${c} en total`,
  conversation: "Conversación",
  emptyThread: "Aún no hay mensajes. Lo que digan los agentes y los cambios de estado aparecerán aquí.",
  commentPlaceholder: "Escribe un comentario… menciona @dev, @planner o @reviewer para despertarlos",
  send: "Enviar",
  stop: "Parar",
  confirmKill: (a: string) => `¿Parar a ${a}? La tarea pasará a Bloqueada.`,
  starting: "Arrancando…",
  noOutput: "Sin salida",

  // new task
  newSubtaskOf: (id: number) => `Nueva subtarea de #${id}`,
  whatToDo: "¿Qué hay que hacer?",
  descLong: "Descripción: contexto, criterios de aceptación, cómo verificarlo…",
  assignTo: "Asignar a",
  plannerDecides: "Planner decide",
  column: "Columna",
  workdir: "Directorio de trabajo",
  workdirHint: "Si es un repo git, cada tarea trabaja en su propio worktree y rama. Vacío: carpeta temporal.",
  dependsHint: "No se empezará hasta que estas estén hechas.",
  createTask: "Crear tarea",

  // focus layout
  allTasks: "Todas las tareas",
  needsYou: "Te necesitan",
  runningView: "En marcha",
  agents: "Agentes",
  hideDone: "Ocultar hechas",
  showDone: "Mostrar hechas",
  filter: "Filtrar…",
  searchOrCommand: "Buscar o ejecutar…",
  noTasks: "No hay tareas aquí.",
  noTasksHint: "Crea una con C o desde ⌘K.",
  selectTask: "Elige una tarea",
  selectTaskHint: "Muévete con J y K, crea con C y usa ⌘K para todo lo demás.",
  needsYouPill: "te necesita",
  moveTo: (s: string) => `Mover a ${s}`,
  assignToAgent: (a: string) => `Asignar a ${a}`,
  startAgents: "Activar agentes",
  pauseAgents: "Pausar agentes",
  switchTheme: (t: string) => `Usar ${t.toLowerCase()}`,
  switchLanguage: "Switch to English",
  goTo: (v: string) => `Ir a ${v}`,
  commands: "Comandos",
  tasks: "Tareas",
  noResults: "Sin resultados",
  inTask: (id: number) => `en #${id}`,
  properties: "Propiedades",
  status_: "Estado",
  today: "Hoy",
  of: "de",
  settings: "Ajustes",
  appearance: "Apariencia",
  themeLabel: "Tema",
  themeShort: { light: "Claro", system: "Sistema", dark: "Oscuro" } as Record<ThemePref, string>,
  dailyBudget: "Presupuesto diario",
  tokenLimits: "Tokens al día",
  tokenLimitsHint:
    "Por motor, tokens de entrada y de salida como los cuenta cada CLI. Vacío es sin límite. Admite 500k o 2M. Codex y Gemini CLI solo dicen lo que usaron al acabar cada ejecución.",
  noLimit: "sin límite",
  tokensTitle: "Tokens usados hoy por motor, frente a su límite diario",
  tokensShort: "tokens",
  tokenLimitInvalid: "Escribe un número de tokens, como 500k o 2M, o déjalo vacío para no poner límite.",
  pullRequests: "Pull requests",
  prMode: { off: "No", open: "Abrir", ask: "Preguntar", auto: "Auto" } as Record<PrMode, string>,
  prModeHint: {
    off: "Las ramas se quedan en tu máquina.",
    open: "Abre la PR al pasar a Revisión. Nadie mergea.",
    ask: "Abre la PR; un agente con permiso pide el merge y tú lo apruebas.",
    auto: "Abre la PR; un agente con permiso pide el merge y se hace al pasar la CI.",
  } as Record<PrMode, string>,
  mergeLabel: "Merge",
  mergeState: (s: "requested" | "approved" | "merged", by: string, sha: string) =>
    s === "requested" ? `${by} pide mergear ${sha}` : s === "approved" ? `Esperando la CI para mergear ${sha}` : `Mergeado (${sha})`,
  approveMerge: "Aprobar merge",
  cancelMerge: "Cancelar",
  mergeNow: "Mergear",
  mergeNowTip: "Mergea la PR de esta tarea cuando pase la CI",
  canMerge: "Puede pedir merges",
  canMergeHint: "Al aprobar una revisión, pide al tablero que mergee la PR (según el modo de Ajustes → GitHub · GitLab)",
  canImportFindings: "Puede importar hallazgos",
  canImportFindingsHint:
    "Puede subir el informe de un escáner sobre la tarea que tiene: los hallazgos esperan en Backlog y su escaneo no verifica arreglos",
  prModeTitle:
    "Al pasar una tarea a Revisión, el tablero sube su rama board/task-N y abre una pull request (merge request en GitLab) con tus credenciales de gh o glab",
  pullRequest: "Pull request",
  newAgent: "Nuevo agente",
  editAgent: (n: string) => `Editar ${n}`,
  createAgent: "Crear agente",
  editAgentCmd: (n: string) => `Editar agente ${n}`,
  agentActions: (n: string) => `Acciones de ${n}`,
  startFrom: "Empezar desde",
  tpl: {
    blank: "En blanco",
    tester: "Tester",
    docs: "Documentación",
    security: "Auditoría",
    triage: "Triaje",
    appsec: "Fix AppSec",
    cloudsec: "Fix cloud",
    secreview: "Revisión",
    threatmodel: "Threat model",
    report: "Informe",
  } as Record<string, string>,
  onlyFindings: "Solo hallazgos de seguridad",
  onlyFindingsHint:
    "Por su cuenta solo coge tareas de hallazgos de escáneres, y los agentes generales que hacen lo mismo (tareas sin asignar o revisiones) se los dejan a él. Lo que se le asigne por nombre lo hace igual.",
  agentName: "Nombre",
  agentNameHint: "Minúsculas, números y guiones. Se usa para asignar tareas y para @mencionarlo.",
  model: "Modelo",
  modelDefault: "Por defecto",
  agentDescription: "Para qué sirve",
  agentDescriptionHint: "Una línea. El planner la lee para decidir a quién asigna cada tarea.",
  agentDescriptionPlaceholder: "p. ej. Escribe y ejecuta tests para cada cambio",
  takesWorkFrom: "Coge trabajo de",
  alsoUnassigned: "También tareas sin asignar",
  instructions: "Instrucciones",
  instructionsHint:
    "Cómo debe trabajar. Se añade a cada ejecución: al prompt de sistema en Claude Code y al principio del prompt en Codex, Gemini CLI, OpenCode, Copilot CLI y Cursor CLI.",
  engine: "Motor",
  engineHint: {
    claude: "Se ejecuta con claude -p (Claude Code).",
    codex: "Se ejecuta con codex exec (OpenAI Codex). Necesita la CLI codex instalada y con sesión iniciada.",
    gemini: "Se ejecuta con gemini -p (Gemini CLI). Necesita la CLI gemini instalada y con sesión iniciada, o GEMINI_API_KEY.",
    opencode:
      "Se ejecuta con opencode run (OpenCode), con el proveedor que elijas. Necesita la CLI opencode instalada y con sesión iniciada en ese proveedor.",
    copilot:
      "Se ejecuta con copilot -p (GitHub Copilot CLI). Necesita la CLI copilot instalada y con sesión iniciada (copilot login), o COPILOT_GITHUB_TOKEN.",
    cursor:
      "Se ejecuta con cursor-agent -p (Cursor CLI), con los comandos dentro de su sandbox y sin red. Necesita la CLI cursor-agent instalada y con sesión iniciada, o CURSOR_API_KEY.",
  } as Record<string, string>,
  codexModelPlaceholder: "Por defecto, o un id de modelo",
  geminiModelPlaceholder: "Por defecto (auto), o p. ej. gemini-2.5-pro",
  opencodeModelPlaceholder: "proveedor/modelo, p. ej. anthropic/claude-sonnet-4-5",
  copilotModelPlaceholder: "Por defecto, o p. ej. claude-sonnet-4.5",
  cursorModelPlaceholder: "Por defecto, o p. ej. sonnet-4.5",
  sandbox: "Sandbox",
  sandboxMode: { "read-only": "Solo lectura", "workspace-write": "Editar su directorio" } as Record<string, string>,
  sandboxHint: {
    "read-only": "Lee y ejecuta comandos, pero no puede escribir en disco.",
    "workspace-write": "Puede escribir en su directorio de trabajo (y en el .git de su worktree). Sin red para los comandos.",
  } as Record<string, string>,
  codexNoBudget: "Codex no informa del coste: sus ejecuciones no cuentan para el presupuesto diario.",
  geminiToolsHint:
    "En Gemini CLI se traducen: Bash(…) a los comandos que puede ejecutar, Edit y Write a editar ficheros, WebFetch y WebSearch a sus herramientas web. Leer ya está permitido.",
  opencodeToolsHint:
    "En OpenCode se traducen a sus permisos: Bash(…) a los comandos que puede ejecutar, Edit y Write a editar ficheros, WebFetch y WebSearch a sus herramientas web. Leer ya está permitido.",
  opencodeBudget: "OpenCode informa del coste: cuenta para el presupuesto diario, y el tablero para la ejecución si pasa de este límite.",
  geminiNoBudget: "Gemini CLI no informa del coste, solo de los tokens: sus ejecuciones no cuentan para el presupuesto diario.",
  copilotToolsHint:
    "En Copilot CLI se traducen a sus permisos: Bash(…) a los comandos que puede ejecutar, Edit y Write a editar ficheros, WebFetch y WebSearch a pedir URLs. Leer ya está permitido.",
  copilotNoBudget:
    "Copilot CLI no informa ni del coste ni de los tokens, solo de las peticiones premium: sus ejecuciones no cuentan para el presupuesto diario ni para los límites de tokens.",
  cursorToolsHint:
    "En Cursor CLI, todos los comandos se ejecutan en su sandbox (sin red, escribiendo solo en su directorio), así que Bash(…) no cambia nada. Edit y Write le dejan editar ficheros y WebFetch pedir URLs.",
  cursorNoBudget: "Cursor CLI informa de los tokens, no del coste: sus ejecuciones no cuentan para el presupuesto diario. Usa un límite de tokens.",
  permissions: "Permisos",
  permMode: { default: "Preguntar", acceptEdits: "Editar ficheros", plan: "Solo planificar" } as Record<string, string>,
  permModeHint: {
    default: "Solo usa las herramientas permitidas abajo; el resto se deniega.",
    acceptEdits: "Puede editar ficheros en su directorio, además de las herramientas permitidas.",
    plan: "Solo lee y propone; no cambia nada.",
  } as Record<string, string>,
  allowedTools: "Herramientas permitidas",
  addTool: "Añadir herramienta, p. ej. Bash(npm *)",
  limits: "Límites por ejecución",
  timeoutMin: "Tiempo máx. (min)",
  budgetPerRun: "Gasto máx. ($)",
  maxAttempts: "Intentos",
  advanced: "Avanzado",
  roleLabel: "Rol",
  roleHint: "Las tareas asignadas a este rol también van a este agente (como «review» para reviewer).",
  agentEnabled: "Activo",
  agentEnabledHint: "Si lo desactivas no coge trabajo nuevo, pero no se borra.",
  confirmDeleteAgent: (n: string) => `¿Borrar el agente ${n}? Se elimina su fichero en agents/.`,
  saved: "Guardado",
  pausedBanner: (n: number) =>
    `Los agentes están en pausa: ${n === 1 ? "1 tarea espera" : `${n} tareas esperan`} y no se lanzará ninguno hasta que los actives.`,
  signedOutTitle: "Este navegador no ha iniciado sesión",
  signedOutBody: "El board solo acepta a quien tiene su token. Abre el enlace que el servidor muestra al arrancar, o genéralo con:",
  signedOutRetry: "Ya lo he abierto",
};

type Dict = typeof es;

const en: Dict = {
  status: { backlog: "Backlog", todo: "To do", in_progress: "In progress", review: "Review", blocked: "Blocked", done: "Done" },
  statusHint: {
    backlog: "Ideas not ready yet",
    todo: "Ready for an agent to pick up",
    in_progress: "An agent is working on it",
    review: "Waiting for the reviewer",
    blocked: "Needs something (often from you)",
    done: "Finished and approved",
  },
  runKind: { work: "work", review: "review", mention: "reply" },
  runStatus: { running: "running", done: "ok", failed: "failed", killed: "stopped", timeout: "timed out" },

  ago: (s) => `${s} ago`,
  you: "You",
  youObj: "you",

  search: "Search tasks or agents…",
  connOn: "Live",
  connOff: "Disconnected from server",
  runnerTitle: "When on, agents pick up tasks on their own",
  agentsWorking: "Agents working",
  agentsPaused: "Agents paused",
  nRunning: (n) => `${n} running`,
  waitingTasks: "waiting for tasks",
  enableToStart: "turn it on to start",
  concurrencyTitle:
    "How many agents can work at the same time (up to 32). Each is a process with its own tests and servers, and they share your account's rate limits: raise it gradually.",
  atOnce: "At once",
  budgetTitle: "Today's spend vs. daily budget (USD)",
  spentOf: (spent) => `Today $${spent} of $`,
  stopAll: "Stop all",
  confirmStopAll: (n) => `Stop the ${n} running agents and pause the runner?`,
  mentionsTitle: "Mentions",
  activity: "Activity",
  newTask: "New task",
  shortcut: (k) => `Shortcut: ${k}`,
  theme: { system: "System theme", light: "Light theme", dark: "Dark theme" },
  language: "Language",

  respondingIn: "replying in",
  reviewing: "reviewing",
  workingOn: "working on",
  disabled: "disabled",
  reviewsColumn: "reviews the Review column",
  plansUnassigned: "plans unassigned tasks",
  freeSeen: (ago) => `idle · seen ${ago}`,
  agentTip: (file, picks, unassigned, model, seen) =>
    `${file}\npicks from: ${picks}${unassigned ? " (+ unassigned)" : ""}\nmodel: ${model ?? "default"}\nseen ${seen} ago`,
  externalAgentTip: (seen) => `external agent (via MCP/CLI)\nseen ${seen} ago`,

  newTaskIn: (col) => `New task in ${col}`,
  subtasksDone: (d, t) => `${d} of ${t} subtasks done`,
  priorityN: (p) => `Priority P${p}`,
  failedAttempts: (n) => `${n} failed attempt(s)`,
  agentWorking: (a) => `${a} working`,
  claimedBy: (a) => `Claimed by ${a}`,
  unassignedTip: "Unassigned: the planner will pick it up",

  ev: {
    created: (title) => `created “${title}”`,
    movedTo: (col) => `moved to ${col}`,
    edited: "edited the task",
    deleted: "deleted the task",
    claimed: "claimed the task",
    released: (col) => `released the task → ${col}`,
    leaseExpired: "claim expired",
    handled: "marked as handled",
    pr: "opened the pull request",
    merge: (s) =>
      s === "requested"
        ? "asked for a merge"
        : s === "approved"
          ? "approved the merge"
          : s === "merged"
            ? "merged the pull request"
            : "called off the merge",
    commented: (body) => `commented: ${body}`,
    started: (kind) => `started ${kind === "review" ? "reviewing" : kind === "mention" ? "replying" : "working"}`,
    ended: (status, cost) => `finished (${status})${cost}`,
    settings: "changed the settings",
    budget: (spent) => `daily budget reached ($${spent})`,
    imported: (n, total) => `imported a report: ${n} new tasks from ${total} findings`,
    dismissed: (why) => `dismissed the finding: ${why}`,
    restored: "restored the finding",
  },
  security: "Security",
  openFindings: "Open",
  overdueN: (n) => `${n} overdue`,
  overdueTip: "Open longer than their severity allows: critical 7 days, high 30, medium 90, low 180",
  meanFix: (d) => (d == null ? "No fixes yet" : `${d} days to fix on average`),
  fixedVerified: (fixed, verified) => `${fixed + verified} fixed, ${verified} verified`,
  exportAudit: "Export audit log",
  exportAuditTip: "Everything the board recorded and every tool each agent used, as JSON lines (for a SIEM or as evidence)",
  securityGate: "Two keys",
  securityGateTitle: "Two approvals from different reviewers for branches that change sensitive files",
  on: "On",
  off: "Off",
  securityGateHint: (on) =>
    on
      ? "A branch that changes auth, secrets, CI, containers, infrastructure or dependencies needs the usual review and a security review (by the security review agent, or by you)."
      : "Off: one review is enough, as always.",
  sensitivePaths: "Sensitive paths",
  sensitivePathsHint: "One glob per line, lowercase.",
  changes: "Changes",
  changesSummary: (files: number) => `${files} ${files === 1 ? "file" : "files"}`,
  changesRange: (branch: string, base: string) => `${branch} against ${base}`,
  changesOfTree: (root: number) => `These are the changes of #${root}'s branch, the top-level task.`,
  changesMerge: (sha: string) => `Showing the reviewed commit, the one that would be merged (${sha}).`,
  changesMoved: (sha: string) => `The branch changed since the review (now ${sha}): the board won't merge it, and the task goes back to review.`,
  changesUncommitted: (n: number) => `${n} uncommitted ${n === 1 ? "change" : "changes"} in the worktree, not shown.`,
  changesTruncated: (max: number) => `More than ${max} files: only the first ones are listed.`,
  changesNone: "The branch changes nothing yet.",
  sensitive: "sensitive",
  sensitiveTitle: "Matches the security gate's sensitive paths",
  expandAll: "Expand all",
  collapseAll: "Collapse all",
  refresh: "Refresh",
  fileStatus: {
    added: "Added",
    deleted: "Deleted",
    modified: "Modified",
    renamed: "Renamed",
    copied: "Copied",
    type_changed: "Type changed",
  },
  omitted: {
    binary: "Binary file: not shown.",
    large: "Too big to show here.",
    budget: "Not shown: the whole diff is too big.",
    submodule: "Submodule: the commit it points at changes.",
  },
  modeNote: { symlink: "symlink", submodule: "submodule", executable: "executable" },
  noTextChanges: "No content changes.",
  notifications: "Notifications",
  browserNotify: "In this browser",
  browserNotifyHint: (state: "on" | "off" | "denied" | "unsupported") =>
    ({
      on: "You get a desktop notification when the board is in the background.",
      off: "Turn it on to hear about it without the board in front of you.",
      denied: "The browser blocks notifications from this site: allow them in its site settings.",
      unsupported: "This browser does not support notifications.",
    })[state],
  notifyWhen: "Notify when",
  notifyKind: {
    needs_you: "An agent needs you",
    merge_approval: "A merge waits for your approval",
    blocked: "A task is given up on",
    budget: "The daily budget is spent",
  },
  webhook: "Webhook",
  webhookHint:
    "Slack, Discord or any URL that takes JSON. It gets the task's number, title and a link, nothing else. The URL stays on this machine and is never shown whole again.",
  webhookSet: (where: string, format: string) => `Sending to ${where} (${format})`,
  remove: "Remove",
  sendTest: "Send a test",
  lastDelivery: (ok: boolean, error?: string) => (ok ? "Last delivery: ok" : `Last delivery: failed (${error ?? "error"})`),
  testSent: (webhook: boolean) => (webhook ? "Test sent." : "Test sent to the browser (no webhook)."),
  notifyTitle: {
    needs_you: "Needs you",
    merge_approval: "Merge waiting for your approval",
    blocked: "Task blocked",
    budget: "Daily budget spent",
    test: "GoatBoard",
  },
  notifyBody: (n: BoardNotification) =>
    n.kind === "test"
      ? "Notifications work."
      : n.kind === "budget" && n.engine
        ? `${n.engine} reached its token limit (${n.used} of ${n.limit}): its agents start nothing else today.`
        : n.kind === "budget"
          ? `$${n.spent?.toFixed(2)} of $${n.budget?.toFixed(2)}: agents start nothing else today.`
          : n.kind === "needs_you"
            ? `${n.actor} on #${n.task_id}: ${n.title ?? ""}`
            : n.kind === "blocked"
              ? `#${n.task_id} ${n.title ?? ""}: ${n.actor === "system" ? "out of attempts" : n.actor}`
              : `#${n.task_id} ${n.title ?? ""}`,
  gateLabel: "Two keys",
  gateFiles: (files, more) => `Changes ${files}${more ? ` and ${more} more` : ""}`,
  gateKeys: (review, security) =>
    [review ? `review: ${review}` : "review missing", security ? `security: ${security}` : "security missing"].join(" · "),
  approveSecurity: "Approve security",
  approveSecurityTip: "Your security key: with the review in, the task moves to Done",
  verified: "Verified by a rescan",
  verifiedN: (n) => `${n} ${n === 1 ? "fix" : "fixes"} verified`,
  goneHint: "The last scan no longer reports it",
  severity: { critical: "Critical", high: "High", medium: "Medium", low: "Low", info: "Info" },
  findingLabel: "Finding",
  whereLabel: "Where",
  seenLabel: "Seen",
  seenText: (first, last, n) => `first ${first} ago · last ${last} ago · ${n} ${n === 1 ? "scan" : "scans"}`,
  dismiss: "Dismiss",
  dismissTip: "A false positive or an accepted risk: the task goes to Done and later scans do not reopen it",
  dismissWhy: "Why? A false positive, an accepted risk…",
  dismissedBy: (who, why) => `Dismissed by ${who}: ${why}`,
  restore: "Restore",
  importReport: "Import scan report",
  importHint:
    "SARIF (Semgrep, CodeQL, Trivy, Checkov, gitleaks, Bandit…), trufflehog JSON, Prowler's OCSF JSON or Nuclei JSON lines. The format is detected.",
  reportFile: "Report",
  readyForAgents: "Ready for agents (To do)",
  readyHint: "Unchecked, the findings wait in Backlog until you move them: nothing runs, or costs, by surprise.",
  minSeverity: "From",
  importBtn: "Import",
  importDone: (created, reopened, updated, skipped, muted) =>
    [
      `${created} new ${created === 1 ? "task" : "tasks"}`,
      reopened && `${reopened} reopened`,
      updated && `${updated} already on the board`,
      skipped && `${skipped} skipped`,
      muted && `${muted} muted in the scanner`,
    ]
      .filter(Boolean)
      .join(" · "),
  showFindings: "Show findings",
  noFindings: "No security findings yet.",
  noFindingsHint: "Import a scanner's report and each finding becomes a task.",
  nothingYet: "Nothing has happened yet.",
  inboxEmpty: "Nothing pending. Agents write @human when they need something from you.",

  taskMissing: (id) => `Task #${id} does not exist.`,
  edit: "Edit",
  delete: "Delete",
  close: "Close (Esc)",
  confirmDelete: (id, title, subs) => `Delete #${id} “${title}”${subs ? " and its subtasks" : ""}?`,
  subtaskOf: (id, title) => `Subtask of #${id} ${title}`,
  cancel: "Cancel",
  save: "Save",
  description: "Description",
  workdirPlaceholder: "Working directory (repo), e.g. ~/code/my-repo",
  addDescription: "+ Add description",
  assignedTo: "Assignee",
  unassignedPlanner: "Unassigned (planner)",
  priority: "Priority",
  priorityOpt: (p) => ["No priority", "Low", "Medium", "Urgent"][p] ?? `P${p}`,
  type_: "Type",
  taskType: { task: "Task", feature: "Feature", bug: "Bug", epic: "Epic" },
  newOfType: (type) => `New ${type.toLowerCase()}`,
  markHandled: "Handled",
  markHandledTip: "Remove from Needs you until someone mentions you again",
  epicHint: "Its subtasks are the work: the epic moves to review once they are all done.",
  claimedByLabel: "Claimed by",
  until: (time) => `until ${time}`,
  directory: "Directory",
  tempFolder: "temporary folder",
  dependsOn: "Depends on",
  waitingN: (n) => `waiting on ${n}`,
  created: "Created",
  createdBy: (who, ago, attempts) => `by ${who}, ${ago} ago${attempts > 0 ? ` · ${attempts} failed attempt(s)` : ""}`,
  subtasks: "Subtasks",
  add: "Add",
  runs: "Runs",
  totalCost: (c) => `$${c} total`,
  conversation: "Conversation",
  emptyThread: "No messages yet. What agents say and status changes will show up here.",
  commentPlaceholder: "Write a comment… mention @dev, @planner or @reviewer to wake them up",
  send: "Send",
  stop: "Stop",
  confirmKill: (a) => `Stop ${a}? The task will move to Blocked.`,
  starting: "Starting…",
  noOutput: "No output",

  newSubtaskOf: (id) => `New subtask of #${id}`,
  whatToDo: "What needs to be done?",
  descLong: "Description: context, acceptance criteria, how to verify it…",
  assignTo: "Assign to",
  plannerDecides: "Planner decides",
  column: "Column",
  workdir: "Working directory",
  workdirHint: "If it is a git repo, each task works in its own worktree and branch. Empty: temporary folder.",
  dependsHint: "It won't start until these are done.",
  createTask: "Create task",

  allTasks: "All tasks",
  needsYou: "Needs you",
  runningView: "Running",
  agents: "Agents",
  hideDone: "Hide done",
  showDone: "Show done",
  filter: "Filter…",
  searchOrCommand: "Search or run a command…",
  noTasks: "No tasks here.",
  noTasksHint: "Create one with C or from ⌘K.",
  selectTask: "Select a task",
  selectTaskHint: "Move with J and K, create with C, and use ⌘K for everything else.",
  needsYouPill: "needs you",
  moveTo: (s) => `Move to ${s}`,
  assignToAgent: (a) => `Assign to ${a}`,
  startAgents: "Start agents",
  pauseAgents: "Pause agents",
  switchTheme: (t) => `Use ${t.toLowerCase()}`,
  switchLanguage: "Cambiar a español",
  goTo: (v) => `Go to ${v}`,
  commands: "Commands",
  tasks: "Tasks",
  noResults: "No results",
  inTask: (id) => `in #${id}`,
  properties: "Properties",
  status_: "Status",
  today: "Today",
  of: "of",
  settings: "Settings",
  appearance: "Appearance",
  themeLabel: "Theme",
  themeShort: { light: "Light", system: "System", dark: "Dark" },
  dailyBudget: "Daily budget",
  tokenLimits: "Tokens a day",
  tokenLimitsHint:
    "Per engine, tokens in and out as each CLI counts them. Empty is no limit. Takes 500k or 2M. Codex and Gemini CLI only report what they used when each run ends.",
  noLimit: "no limit",
  tokensTitle: "Tokens used today per engine, against its daily limit",
  tokensShort: "tokens",
  tokenLimitInvalid: "Enter a number of tokens, such as 500k or 2M, or leave it empty for no limit.",
  pullRequests: "Pull requests",
  prMode: { off: "Off", open: "Open", ask: "Ask me", auto: "Auto" },
  prModeHint: {
    off: "Branches stay on your machine.",
    open: "Opens the pull request when a task reaches Review. Nobody merges.",
    ask: "Opens the pull request; an agent allowed to merge asks, and you approve.",
    auto: "Opens the pull request; an agent allowed to merge asks, and it merges once checks pass.",
  },
  mergeLabel: "Merge",
  mergeState: (s, by, sha) =>
    s === "requested" ? `${by} asks to merge ${sha}` : s === "approved" ? `Waiting for checks to merge ${sha}` : `Merged (${sha})`,
  approveMerge: "Approve merge",
  cancelMerge: "Call off",
  mergeNow: "Merge",
  mergeNowTip: "Merge this task's pull request once its checks pass",
  canMerge: "Can ask for merges",
  canMergeHint: "When it approves a review, it asks the board to merge the pull request (as set in Settings → GitHub · GitLab)",
  canImportFindings: "Can import findings",
  canImportFindingsHint:
    "It can hand the board a scanner's report about the task it holds: findings wait in Backlog and its scan never verifies a fix",
  prModeTitle:
    "When a task reaches Review, the board pushes its board/task-N branch and opens a pull request (a merge request on GitLab) with your gh or glab credentials",
  pullRequest: "Pull request",
  newAgent: "New agent",
  editAgent: (n) => `Edit ${n}`,
  createAgent: "Create agent",
  editAgentCmd: (n) => `Edit agent ${n}`,
  agentActions: (n) => `Actions for ${n}`,
  startFrom: "Start from",
  tpl: {
    blank: "Blank",
    tester: "Tester",
    docs: "Docs writer",
    security: "Audit",
    triage: "Triage",
    appsec: "AppSec fix",
    cloudsec: "Cloud fix",
    secreview: "Review",
    threatmodel: "Threat model",
    report: "Report",
  },
  onlyFindings: "Only security findings",
  onlyFindingsHint:
    "On its own it takes only tasks made from scanner findings, and the general agents doing the same step (unassigned work or reviews) leave those to it. Tasks assigned to it by name it does anyway.",
  agentName: "Name",
  agentNameHint: "Lowercase letters, digits and dashes. Used to assign tasks and to @mention it.",
  model: "Model",
  modelDefault: "Default",
  agentDescription: "What it's for",
  agentDescriptionHint: "One line. The planner reads it to decide who gets each task.",
  agentDescriptionPlaceholder: "e.g. Writes and runs tests for every change",
  takesWorkFrom: "Takes work from",
  alsoUnassigned: "Also unassigned tasks",
  instructions: "Instructions",
  instructionsHint:
    "How it should work. Added to every run: to the system prompt in Claude Code, at the start of the prompt in Codex, Gemini CLI, OpenCode, Copilot CLI and Cursor CLI.",
  engine: "Engine",
  engineHint: {
    claude: "Runs with claude -p (Claude Code).",
    codex: "Runs with codex exec (OpenAI Codex). Needs the codex CLI installed and signed in.",
    gemini: "Runs with gemini -p (Gemini CLI). Needs the gemini CLI installed and signed in, or GEMINI_API_KEY.",
    opencode: "Runs with opencode run (OpenCode), on the provider you choose. Needs the opencode CLI installed and signed in to that provider.",
    copilot: "Runs with copilot -p (GitHub Copilot CLI). Needs the copilot CLI installed and signed in (copilot login), or COPILOT_GITHUB_TOKEN.",
    cursor:
      "Runs with cursor-agent -p (Cursor CLI), with commands in its sandbox and no network. Needs the cursor-agent CLI installed and signed in, or CURSOR_API_KEY.",
  },
  codexModelPlaceholder: "Default, or a model id",
  geminiModelPlaceholder: "Default (auto), or e.g. gemini-2.5-pro",
  opencodeModelPlaceholder: "provider/model, e.g. anthropic/claude-sonnet-4-5",
  copilotModelPlaceholder: "Default, or e.g. claude-sonnet-4.5",
  cursorModelPlaceholder: "Default, or e.g. sonnet-4.5",
  sandbox: "Sandbox",
  sandboxMode: { "read-only": "Read only", "workspace-write": "Edit its directory" },
  sandboxHint: {
    "read-only": "Reads and runs commands, but cannot write to disk.",
    "workspace-write": "May write in its working directory (and its worktree's .git). No network for commands.",
  },
  codexNoBudget: "Codex does not report cost: its runs do not count towards the daily budget.",
  geminiToolsHint:
    "On Gemini CLI they are translated: Bash(…) to the commands it may run, Edit and Write to editing files, WebFetch and WebSearch to its web tools. Reading is allowed already.",
  opencodeToolsHint:
    "On OpenCode they become its permissions: Bash(…) the commands it may run, Edit and Write editing files, WebFetch and WebSearch its web tools. Reading is allowed already.",
  opencodeBudget: "OpenCode reports cost: it counts towards the daily budget, and the board stops a run that goes over this limit.",
  geminiNoBudget: "Gemini CLI reports tokens, not cost: its runs do not count towards the daily budget.",
  copilotToolsHint:
    "On Copilot CLI they become its permissions: Bash(…) the commands it may run, Edit and Write editing files, WebFetch and WebSearch fetching URLs. Reading is allowed already.",
  copilotNoBudget:
    "Copilot CLI reports neither cost nor tokens, only premium requests: its runs count towards neither the daily budget nor the token limits.",
  cursorToolsHint:
    "On Cursor CLI every command runs in its sandbox (no network, writes only in its directory), so Bash(…) changes nothing. Edit and Write let it edit files, WebFetch fetch URLs.",
  cursorNoBudget: "Cursor CLI reports tokens, not cost: its runs do not count towards the daily budget. Use a token limit.",
  permissions: "Permissions",
  permMode: { default: "Ask", acceptEdits: "Edit files", plan: "Plan only" },
  permModeHint: {
    default: "Only the tools allowed below; everything else is denied.",
    acceptEdits: "May edit files in its directory, plus the tools allowed below.",
    plan: "Only reads and proposes; changes nothing.",
  },
  allowedTools: "Allowed tools",
  addTool: "Add a tool, e.g. Bash(npm *)",
  limits: "Limits per run",
  timeoutMin: "Max time (min)",
  budgetPerRun: "Max spend ($)",
  maxAttempts: "Attempts",
  advanced: "Advanced",
  roleLabel: "Role",
  roleHint: "Tasks assigned to this role also go to this agent (like “review” for reviewer).",
  agentEnabled: "Enabled",
  agentEnabledHint: "When off it takes no new work, but it is not deleted.",
  confirmDeleteAgent: (n) => `Delete the agent ${n}? Its file in agents/ is removed.`,
  saved: "Saved",
  pausedBanner: (n) => `Agents are paused: ${n === 1 ? "1 task is" : `${n} tasks are`} waiting, and none will start until you turn them on.`,
  signedOutTitle: "This browser is not signed in",
  signedOutBody: "The board only lets in whoever has its token. Open the link the server prints when it starts, or get it with:",
  signedOutRetry: "I have opened it",
};

const DICTS: Record<Lang, Dict> = { es, en };

interface Prefs {
  lang: Lang;
  setLang: (l: Lang) => void;
  t: Dict;
  theme: ThemePref;
  setTheme: (t: ThemePref) => void;
  resolvedTheme: "light" | "dark";
}

const Ctx = createContext<Prefs | null>(null);

const initialLang = (): Lang => {
  const saved = localStorage.getItem("lang");
  if (saved === "es" || saved === "en") return saved;
  return navigator.language.toLowerCase().startsWith("es") ? "es" : "en";
};
const initialTheme = (): ThemePref => {
  const saved = localStorage.getItem("theme");
  return saved === "light" || saved === "dark" ? saved : "system";
};
const darkQuery = () => window.matchMedia("(prefers-color-scheme: dark)");

export function PrefsProvider({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState<Lang>(initialLang);
  const [theme, setThemeState] = useState<ThemePref>(initialTheme);
  const [systemDark, setSystemDark] = useState(() => darkQuery().matches);

  useEffect(() => {
    const q = darkQuery();
    const on = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    q.addEventListener("change", on);
    return () => q.removeEventListener("change", on);
  }, []);

  const resolvedTheme = theme === "system" ? (systemDark ? "dark" : "light") : theme;
  useEffect(() => {
    document.documentElement.dataset.theme = resolvedTheme;
  }, [resolvedTheme]);
  useEffect(() => {
    document.documentElement.lang = lang;
  }, [lang]);

  const value = useMemo<Prefs>(
    () => ({
      lang,
      t: DICTS[lang],
      setLang: (l) => {
        localStorage.setItem("lang", l);
        setLangState(l);
      },
      theme,
      resolvedTheme,
      setTheme: (t) => {
        if (t === "system") localStorage.removeItem("theme");
        else localStorage.setItem("theme", t);
        setThemeState(t);
      },
    }),
    [lang, theme, resolvedTheme],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function usePrefs() {
  const v = useContext(Ctx);
  if (!v) throw new Error("usePrefs outside PrefsProvider");
  return v;
}
