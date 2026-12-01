/**
 * Quick capture (backlog P5-04, ADR-0052): short notes captured from anywhere into an inbox, later
 * triaged into a task or a journal entry, or discarded. Capture text is private user content: it
 * never reaches logs, analytics or admin views.
 */

export const CAPTURE_LIMITS = {
  textMaxLength: 2_000,
  /** Most captures a user can hold in the inbox at once. */
  inboxMax: 500,
  listDefault: 50,
  listMax: 100,
} as const;

export const CAPTURE_STATUS_VALUES = ['inbox', 'converted', 'discarded'] as const;
export type CaptureStatus = (typeof CAPTURE_STATUS_VALUES)[number];

export const CAPTURE_CONVERT_KINDS = ['task', 'journal'] as const;
export type CaptureConvertKind = (typeof CAPTURE_CONVERT_KINDS)[number];

/** One captured note, as read by its owner. */
export interface Capture {
  id: string;
  /** 1..2000 characters, line breaks kept. */
  text: string;
  status: CaptureStatus;
  /** What it became (`converted` only); the task or entry may since have been deleted. */
  convertedKind: CaptureConvertKind | null;
  convertedId: string | null;
  /** Send as `expectedVersion` on an edit, convert, discard or delete. */
  version: number;
  createdAt: string;
  updatedAt: string;
}

/** `GET /captures`: newest first, plus how many captures wait in the inbox. */
export interface CaptureList {
  data: Capture[];
  page: { nextCursor: string | null; hasMore: boolean; limit: number };
  inboxCount: number;
}

/** `POST /captures/{id}/convert`: the converted capture and the id of what it became. */
export interface CaptureConversion {
  capture: Capture;
  kind: CaptureConvertKind;
  /** The new task's id or the new journal entry's id. */
  targetId: string;
  /** The journal entry's local date (`journal` only). */
  entryDate: string | null;
}
