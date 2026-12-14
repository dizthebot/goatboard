import { createContext, type ReactNode, useContext, useEffect, useMemo, useState } from "react";
import type { Run, Status } from "./api.ts";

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
  concurrencyTitle: "Cuántos agentes pueden trabajar a la vez",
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
    commented: (body: string) => `comentó: ${body}`,
    started: (kind: Run["kind"]) => `empezó a ${kind === "review" ? "revisar" : kind === "mention" ? "responder" : "trabajar"}`,
    ended: (status: string, cost: string) => `terminó (${status})${cost}`,
    settings: "cambió la configuración",
    budget: (spent: string) => `presupuesto diario alcanzado ($${spent})`,
  },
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
  workdirPlaceholder: "Directorio de trabajo (repo), p. ej. ~/own_stuff/tagctl",
  addDescription: "+ Añadir descripción",
  assignedTo: "Asignada a",
  unassignedPlanner: "Sin asignar (planner)",
  priority: "Prioridad",
  priorityOpt: (p: number) => ["Sin prioridad", "Baja", "Media", "Urgente"][p] ?? `P${p}`,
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
  pausedBanner: (n: number) =>
    `Los agentes están en pausa: ${n === 1 ? "1 tarea espera" : `${n} tareas esperan`} y no se lanzará ninguno hasta que los actives.`,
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
  concurrencyTitle: "How many agents can work at the same time",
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
    commented: (body) => `commented: ${body}`,
    started: (kind) => `started ${kind === "review" ? "reviewing" : kind === "mention" ? "replying" : "working"}`,
    ended: (status, cost) => `finished (${status})${cost}`,
    settings: "changed the settings",
    budget: (spent) => `daily budget reached ($${spent})`,
  },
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
  workdirPlaceholder: "Working directory (repo), e.g. ~/own_stuff/tagctl",
  addDescription: "+ Add description",
  assignedTo: "Assignee",
  unassignedPlanner: "Unassigned (planner)",
  priority: "Priority",
  priorityOpt: (p) => ["No priority", "Low", "Medium", "Urgent"][p] ?? `P${p}`,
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
  pausedBanner: (n) => `Agents are paused: ${n === 1 ? "1 task is" : `${n} tasks are`} waiting, and none will start until you turn them on.`,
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
