/**
 * Operator task sources for the gate (TIF-265): the built-in `myco-run` tasks and an
 * operator JSON file. Both are read by the operator's process; neither is reachable
 * through a gate request.
 */
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { RUN_TASK_IDS, runTask } from "../discovery/run-tasks.ts";
import type { TaskEntry } from "./gate.ts";

/**
 * The open flags for `--tasks` (#815 F2): no symbolic link as the last component, and never
 * block in `open` (a FIFO with no writer would otherwise hang the CLI until killed).
 */
const TASKS_OPEN_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0);

/**
 * `--tasks` names something that is not a regular file: a FIFO, a device, a directory, a
 * socket, or a symbolic link. Fixed text: it quotes no path. Both CLIs map it to a usage error.
 */
export class TasksFileNotRegular extends Error {
  constructor() {
    super("--tasks is not a regular file");
    this.name = "TasksFileNotRegular";
  }
}

/**
 * The bytes of the operator's tasks file, read only when it is a regular file. The open
 * never blocks and never follows a final symbolic link (`ELOOP`, refused); the type check
 * is `fstat` on the opened descriptor, so it is about the file that is read. Any other open
 * error (a missing file, no permission) is thrown as it was before.
 */
function readTasksText(path: string): string {
  let fd: number;
  try {
    fd = openSync(path, TASKS_OPEN_FLAGS);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") throw new TasksFileNotRegular();
    throw error;
  }
  try {
    if (!fstatSync(fd).isFile()) throw new TasksFileNotRegular();
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

/**
 * `myco-run`'s tasks (df-s01, df-s02) as gate tasks. The state file is the task's store
 * path relative to the session read root, so a run's evidence location mirrors that root.
 */
export function builtinTasks(): TaskEntry[] {
  return RUN_TASK_IDS.map((id) => {
    const task = runTask(id);
    return {
      id: task.id,
      title: task.title,
      family: "todo-items",
      stateFile: task.storePath,
      spec: { items: [...task.items] },
    };
  });
}

/**
 * Read an operator tasks file: `{ "tasks": [ { id, family, stateFile, spec, title? } ] }`.
 * Shape errors throw; spec validation happens in `buildRegistry`. A path that is not a
 * regular file (FIFO, device, directory, symbolic link) throws `TasksFileNotRegular`
 * without blocking.
 */
export function loadTasksFile(path: string): TaskEntry[] {
  const parsed: unknown = JSON.parse(readTasksText(path));
  const tasks = (parsed as { tasks?: unknown } | null)?.tasks;
  if (!Array.isArray(tasks)) throw new Error(`${path}: expected { "tasks": [...] }`);
  return tasks.map((raw, index) => {
    if (typeof raw !== "object" || raw === null)
      throw new Error(`${path}: tasks[${index}] is not an object`);
    const entry = raw as Record<string, unknown>;
    return {
      id: String(entry.id),
      family: String(entry.family),
      stateFile: String(entry.stateFile),
      spec: entry.spec,
      ...(typeof entry.title === "string" ? { title: entry.title } : {}),
    };
  });
}
