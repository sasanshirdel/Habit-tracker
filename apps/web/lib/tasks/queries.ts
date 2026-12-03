'use client';

import type {
  Task,
  TaskList,
  TaskListState,
  TaskPriority,
  TaskSort,
  TaskStatus,
  TaskTagList,
} from '@habit/shared-types';
import {
  taskQuadrantOf,
  type TaskCreateInput,
  type TaskUpdateInput,
} from '@habit/shared-validation';
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query';
import { api } from '@/lib/api/api';
import { sendOrQueue } from '@/lib/offline/client';

/**
 * Data layer of the task views (backlog P4-06, ADR-0043) on the P1-12 client and TanStack Query,
 * over the P4-04 tasks API (ADR-0040). UX only: the API scopes and validates everything.
 */

export const tasksQueryKey = ['tasks'] as const;
export const taskListsKey = ['tasks', 'list'] as const;

export interface TaskFilters {
  state: TaskListState;
  status: TaskStatus | null;
  priority: TaskPriority | null;
  /** A category id, `none` (uncategorised) or `null` (all). */
  categoryId: string | null;
  /** A goal id, `none` (no goal) or `null` (all). */
  goalId: string | null;
  tagId: string | null;
  /** Inclusive local due-date range; `''` = open. */
  dueFrom: string;
  dueTo: string;
  /** Title search (debounced by the view); `''` = none. */
  q: string;
  sort: TaskSort;
}

export const DEFAULT_TASK_FILTERS: TaskFilters = {
  state: 'active',
  status: null,
  priority: null,
  categoryId: null,
  goalId: null,
  tagId: null,
  dueFrom: '',
  dueTo: '',
  q: '',
  sort: 'priority',
};

/** The list as it first opens (active, nothing filtered): the one the offline snapshot keeps. */
export function isDefaultTaskList(filters: TaskFilters): boolean {
  return (
    filters.state === DEFAULT_TASK_FILTERS.state &&
    filters.sort === DEFAULT_TASK_FILTERS.sort &&
    !hasTaskFilters(filters)
  );
}

/** Whether any filter (not the state, the sort or the search) narrows the list. */
export function hasTaskFilters(filters: TaskFilters): boolean {
  return (
    filters.status !== null ||
    filters.priority !== null ||
    filters.categoryId !== null ||
    filters.goalId !== null ||
    filters.tagId !== null ||
    filters.dueFrom !== '' ||
    filters.dueTo !== '' ||
    filters.q.trim() !== ''
  );
}

/** The `GET /tasks` query of the views: top-level tasks only (subtasks live in their parent). */
export function taskListQuery(filters: TaskFilters): Record<string, string | undefined> {
  const q = filters.q.trim();
  const range =
    filters.dueFrom && filters.dueTo && filters.dueTo < filters.dueFrom
      ? { dueFrom: filters.dueTo, dueTo: filters.dueFrom }
      : { dueFrom: filters.dueFrom, dueTo: filters.dueTo };
  return {
    state: filters.state,
    sort: filters.sort,
    parentId: 'none',
    status: filters.status ?? undefined,
    priority: filters.priority ?? undefined,
    categoryId: filters.categoryId ?? undefined,
    goalId: filters.goalId ?? undefined,
    tagId: filters.tagId ?? undefined,
    dueFrom: range.dueFrom || undefined,
    dueTo: range.dueTo || undefined,
    q: q ? q.slice(0, 100) : undefined,
  };
}

export function useTasks(filters: TaskFilters) {
  return useQuery({
    queryKey: [...taskListsKey, filters] as const,
    queryFn: ({ signal }) => api.get<TaskList>('/tasks', { query: taskListQuery(filters), signal }),
    placeholderData: keepPreviousData,
  });
}

/** The (not deleted) subtasks of a task, for its dialog. */
export function useSubtasks(parentId: string | null) {
  return useQuery({
    queryKey: ['tasks', 'subtasks', parentId] as const,
    queryFn: ({ signal }) =>
      api.get<TaskList>('/tasks', {
        query: { parentId: parentId ?? undefined, state: 'active', sort: 'created' },
        signal,
      }),
    select: (list) => [...list.data].reverse(),
    enabled: parentId !== null,
  });
}

export function useTaskTags() {
  return useQuery({
    queryKey: ['tasks', 'tags'] as const,
    queryFn: ({ signal }) => api.get<TaskTagList>('/task-tags', { signal }),
    select: (list) => list.data,
  });
}

function refreshTasks(queryClient: QueryClient) {
  // Goal pages show linked tasks and their counts (P4-03).
  void queryClient.invalidateQueries({ queryKey: ['goals', 'links'] });
  return queryClient.invalidateQueries({ queryKey: tasksQueryKey });
}

export function useCreateTask() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: TaskCreateInput) => api.post<Task>('/tasks', body),
    onSuccess: () => refreshTasks(queryClient),
  });
}

export function useUpdateTask() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: TaskUpdateInput }) =>
      api.patch<Task>(`/tasks/${id}`, body),
    onSuccess: () => refreshTasks(queryClient),
  });
}

type ListSnapshot = [readonly unknown[], TaskList | undefined][];

/** Puts `status` on the task in every cached list (the optimistic half of a move). */
function patchCachedStatus(queryClient: QueryClient, taskId: string, status: TaskStatus) {
  queryClient.setQueriesData<TaskList>({ queryKey: taskListsKey }, (list) =>
    list
      ? {
          ...list,
          data: list.data.map((task) => (task.id === taskId ? { ...task, status } : task)),
        }
      : list,
  );
}

/**
 * Moves a task to another status (a kanban drop, a keyboard move or "Move to…"). Optimistic: every
 * cached list shows the new status at once and gets its snapshot back if the API refuses —
 * including a `409 VERSION_CONFLICT` when the task changed elsewhere (`expectedVersion`).
 */
export function useMoveTask() {
  const queryClient = useQueryClient();
  return useMutation({
    // Offline (or no response): queued and replayed later against the version seen now (P8-03,
    // ADR-0069: a conflict is shown, never overwritten); `null` = queued, the status stays.
    mutationFn: ({ task, status }: { task: Pick<Task, 'id' | 'version'>; status: TaskStatus }) =>
      sendOrQueue(
        () => api.patch<Task>(`/tasks/${task.id}`, { status, expectedVersion: task.version }),
        'task.setStatus',
        { taskId: task.id, status, expectedVersion: task.version },
        globalThis.crypto.randomUUID(),
      ),
    networkMode: 'always',
    onMutate: async ({ task, status }) => {
      await queryClient.cancelQueries({ queryKey: taskListsKey });
      const snapshot: ListSnapshot = queryClient.getQueriesData<TaskList>({
        queryKey: taskListsKey,
      });
      patchCachedStatus(queryClient, task.id, status);
      return { snapshot };
    },
    onError: (_error, _vars, context) => {
      for (const [key, data] of context?.snapshot ?? []) queryClient.setQueryData(key, data);
    },
    onSettled: (result) => (result === null ? undefined : refreshTasks(queryClient)),
  });
}

/**
 * Moves a task between Eisenhower quadrants or back to the unclassified tray (P4-08, ADR-0046): a
 * matrix drop, a keyboard move or "Move to…". Optimistic like {@link useMoveTask}: every cached
 * list shows the new flags and quadrant at once and gets its snapshot back if the API refuses
 * (`409 VERSION_CONFLICT` when the task changed elsewhere).
 */
export function useClassifyTask() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      task,
      urgent,
      important,
    }: {
      task: Pick<Task, 'id' | 'version'>;
      urgent: boolean | null;
      important: boolean | null;
    }) =>
      api.patch<Task>(`/tasks/${task.id}`, { urgent, important, expectedVersion: task.version }),
    onMutate: async ({ task, urgent, important }) => {
      await queryClient.cancelQueries({ queryKey: taskListsKey });
      const snapshot: ListSnapshot = queryClient.getQueriesData<TaskList>({
        queryKey: taskListsKey,
      });
      const quadrant = taskQuadrantOf(urgent, important);
      queryClient.setQueriesData<TaskList>({ queryKey: taskListsKey }, (list) =>
        list
          ? {
              ...list,
              data: list.data.map((item) =>
                item.id === task.id ? { ...item, urgent, important, quadrant } : item,
              ),
            }
          : list,
      );
      return { snapshot };
    },
    onError: (_error, _vars, context) => {
      for (const [key, data] of context?.snapshot ?? []) queryClient.setQueryData(key, data);
    },
    onSettled: () => refreshTasks(queryClient),
  });
}

export type TaskLifecycleAction = 'archive' | 'restore' | 'delete' | 'undelete';

/** Archive, restore, delete (soft, restorable for 30 days) or undelete one task. */
export function useTaskLifecycle() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      task,
      action,
    }: {
      task: Pick<Task, 'id' | 'version'>;
      action: TaskLifecycleAction;
    }) =>
      action === 'delete'
        ? api.delete<void>(`/tasks/${task.id}`, { query: { expectedVersion: task.version } })
        : api
            .post<Task>(`/tasks/${task.id}/${action}`, undefined, {
              query: { expectedVersion: task.version },
            })
            .then(() => undefined),
    onSuccess: () => refreshTasks(queryClient),
  });
}

/** Checklist writes of one task; each answers the whole task (with its new version). */
export function useChecklist() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (
      write:
        | { kind: 'add'; task: Task; title: string }
        | { kind: 'toggle'; task: Task; itemId: string; done: boolean }
        | { kind: 'remove'; task: Task; itemId: string }
        | { kind: 'order'; task: Task; itemIds: string[] },
    ): Promise<Task> => {
      const base = `/tasks/${write.task.id}/checklist`;
      const expectedVersion = write.task.version;
      switch (write.kind) {
        case 'add':
          return api.post<Task>(base, { title: write.title, expectedVersion });
        case 'toggle':
          return api.patch<Task>(`${base}/${write.itemId}`, { done: write.done, expectedVersion });
        case 'remove':
          return api.delete<Task>(`${base}/${write.itemId}`, { query: { expectedVersion } });
        case 'order':
          return api.put<Task>(`${base}/order`, { itemIds: write.itemIds, expectedVersion });
      }
    },
    onSettled: () => refreshTasks(queryClient),
  });
}
