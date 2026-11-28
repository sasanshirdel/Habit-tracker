import { localDateAt, type StatusVersionInput } from '@habit/habit-engine';
import type { DatabaseTransaction } from '../../database/index.js';
import type { Habit as HabitRow } from '../../generated/prisma/client.js';
import { fromDbDate, toScheduleVersion } from './habit-mappers.js';

/**
 * Everything about a habit the engine's status and metrics computations need besides its
 * records (P3-04, ADR-0031; P3-05, ADR-0034): its schedule versions (with targets), the habit's
 * pauses together with the user's vacations, and its archive day in the user's time zone.
 */
export interface HabitFacts {
  row: HabitRow;
  versions: StatusVersionInput[];
  pauses: { startsOn: string; endsOn: string | null }[];
  archivedOn: string | null;
}

export async function loadHabitFacts(
  db: DatabaseTransaction,
  row: HabitRow,
  timeZone: string,
): Promise<HabitFacts> {
  const versionRows = await db.habitScheduleVersion.findMany({
    where: { habitId: row.id },
    orderBy: { effectiveFrom: 'asc' },
  });
  // The habit's pauses and the user's vacations (habit_id null) apply together (ADR-0029).
  const pauseRows = await db.habitPause.findMany({
    where: { userId: row.userId, OR: [{ habitId: row.id }, { habitId: null }] },
    orderBy: { startsOn: 'asc' },
  });
  return {
    row,
    versions: versionRows.map((v) => {
      const { createdAt: _createdAt, ...version } = toScheduleVersion(v);
      return version;
    }),
    pauses: pauseRows.map((p) => ({
      startsOn: fromDbDate(p.startsOn),
      endsOn: p.endsOn === null ? null : fromDbDate(p.endsOn),
    })),
    // The archive instant's local date in the user's zone is the first untracked day.
    archivedOn: row.archivedAt === null ? null : localDateAt(row.archivedAt, timeZone),
  };
}

/** The engine's habit fields (without versions' records and the range) of loaded facts. */
export function engineHabitOf(facts: HabitFacts) {
  return {
    startsOn: fromDbDate(facts.row.startsOn),
    endsOn: facts.row.endsOn === null ? null : fromDbDate(facts.row.endsOn),
    archivedOn: facts.archivedOn,
    versions: facts.versions,
    pauses: facts.pauses,
  };
}
