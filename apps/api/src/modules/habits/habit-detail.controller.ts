import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import type { HabitActivityItem, HabitNote, Paginated } from '@habit/shared-types';
import {
  HABIT_NOTES_MAX_PER_HABIT,
  type HabitActivityQuery,
  type HabitNoteCreateRequest,
  type HabitNoteListQuery,
  type HabitNoteUpdateRequest,
} from '@habit/shared-validation';
import { CurrentUser, type RequestPrincipal } from '../../common/auth/index.js';
import { ApiException } from '../../common/errors/api-exception.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { ApiDoc, ApiTag, validationFailedErrorSchema } from '../../openapi/index.js';
import { habitIdParamSchema, habitNotFoundErrorSchema } from './habit-check-in.schemas.js';
import {
  activityQuerySchema,
  habitActivityListSchema,
  habitNoteConflictErrorSchema,
  habitNoteListSchema,
  habitNoteNotFoundErrorSchema,
  habitNoteRefusedErrorSchema,
  habitNoteSchema,
  noteCreateBodySchema,
  noteIdParamSchema,
  noteListQuerySchema,
  noteUpdateBodySchema,
} from './habit-detail.schemas.js';
import {
  HabitDetailService,
  HabitNoteError,
  HabitNoteNotFoundError,
} from './habit-detail.service.js';
import { HabitNotFoundError } from './habit-schedule.service.js';

const PROTECTED_NOTE =
  'Signed in only; writes also need the CSRF token (ADR-0019). Rate-limit class `default` ' +
  '(per user). Notes are private: another user’s habit or note answers 404 exactly like a ' +
  'missing one.';

/** Maps the service's domain errors onto the API error envelope (ADR-0009). */
function toApiError(error: unknown): unknown {
  if (error instanceof HabitNotFoundError) {
    return new ApiException(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'Habit not found.');
  }
  if (error instanceof HabitNoteNotFoundError) {
    return new ApiException(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'Note not found.');
  }
  if (!(error instanceof HabitNoteError)) return error;
  switch (error.code) {
    case 'DATE_IN_FUTURE':
      return new ApiException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'DATE_IN_FUTURE',
        error.message,
        error.details,
      );
    case 'HABIT_ARCHIVED':
    case 'VERSION_CONFLICT':
      return new ApiException(HttpStatus.CONFLICT, error.code, error.message, error.details);
    case 'NOTE_LIMIT':
      return new ApiException(HttpStatus.CONFLICT, 'CONFLICT', error.message, error.details);
  }
}

async function mapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw toApiError(error);
  }
}

const habitNotFound = { description: 'No such habit of yours.', schema: habitNotFoundErrorSchema };
const noteNotFound = {
  description: 'No such habit or note of yours.',
  schema: habitNoteNotFoundErrorSchema,
};
const conflict = { description: 'Conflict.', schema: habitNoteConflictErrorSchema };
const refused = {
  description: 'The day is after your today.',
  schema: habitNoteRefusedErrorSchema,
};
const invalid = { description: 'Malformed body.', schema: validationFailedErrorSchema };

/**
 * The habit detail page's own reads and writes (backlog P3-09, ADR-0037) under
 * `/api/v1/habits/{habitId}`: private notes (CRUD) and the activity log. No `@Public`, so the
 * global `AuthGuard` requires a session and, for writes, the CSRF token; every query is
 * owner-scoped. The page also reads the habit (`HabitsController`), its statuses
 * (`HabitCheckInController`) and metrics (`HabitMetricsController`).
 */
@ApiTag('Habit notes and activity', 'Private notes on a habit and its activity log.')
@Controller('habits/:habitId')
export class HabitDetailController {
  constructor(private readonly detail: HabitDetailService) {}

  @ApiDoc({
    operationId: 'listHabitNotes',
    summary: 'Notes of a habit',
    description: `Your notes on the habit, newest first (archived habits included). ${PROTECTED_NOTE}`,
    responses: {
      200: { description: 'A page of notes.', schema: habitNoteListSchema },
      400: { description: 'Malformed query or cursor.', schema: validationFailedErrorSchema },
      404: habitNotFound,
    },
  })
  @Get('notes')
  listNotes(
    @CurrentUser() user: RequestPrincipal,
    @Param('habitId', new ZodValidationPipe(habitIdParamSchema)) habitId: string,
    @Query(new ZodValidationPipe(noteListQuerySchema)) query: HabitNoteListQuery,
  ): Promise<Paginated<HabitNote>> {
    return mapped(() => this.detail.listNotes(user.userId, habitId, query));
  }

  @ApiDoc({
    operationId: 'createHabitNote',
    summary: 'Add a note',
    description:
      'Adds a private note to the habit, optionally about one day (not after your today). ' +
      `A habit holds at most ${HABIT_NOTES_MAX_PER_HABIT} notes; archived habits are ` +
      `read-only. ${PROTECTED_NOTE}`,
    responses: {
      201: { description: 'The note.', schema: habitNoteSchema },
      400: invalid,
      404: habitNotFound,
      409: conflict,
      422: refused,
    },
  })
  @Post('notes')
  createNote(
    @CurrentUser() user: RequestPrincipal,
    @Param('habitId', new ZodValidationPipe(habitIdParamSchema)) habitId: string,
    @Body(new ZodValidationPipe(noteCreateBodySchema)) body: HabitNoteCreateRequest,
  ): Promise<HabitNote> {
    return mapped(() => this.detail.createNote(user.userId, habitId, body));
  }

  @ApiDoc({
    operationId: 'updateHabitNote',
    summary: 'Edit a note',
    description:
      'Changes a note’s text and/or day; a request that changes nothing returns the note ' +
      `unchanged and never conflicts. ${PROTECTED_NOTE}`,
    responses: {
      200: { description: 'The note.', schema: habitNoteSchema },
      400: invalid,
      404: noteNotFound,
      409: conflict,
      422: refused,
    },
  })
  @Patch('notes/:noteId')
  updateNote(
    @CurrentUser() user: RequestPrincipal,
    @Param('habitId', new ZodValidationPipe(habitIdParamSchema)) habitId: string,
    @Param('noteId', new ZodValidationPipe(noteIdParamSchema)) noteId: string,
    @Body(new ZodValidationPipe(noteUpdateBodySchema)) body: HabitNoteUpdateRequest,
  ): Promise<HabitNote> {
    return mapped(() => this.detail.updateNote(user.userId, habitId, noteId, body));
  }

  @ApiDoc({
    operationId: 'deleteHabitNote',
    summary: 'Delete a note',
    description: `Erases the note for good (it also leaves the activity log). ${PROTECTED_NOTE}`,
    responses: {
      204: { description: 'Deleted.' },
      404: noteNotFound,
      409: conflict,
    },
  })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete('notes/:noteId')
  async deleteNote(
    @CurrentUser() user: RequestPrincipal,
    @Param('habitId', new ZodValidationPipe(habitIdParamSchema)) habitId: string,
    @Param('noteId', new ZodValidationPipe(noteIdParamSchema)) noteId: string,
  ): Promise<void> {
    await mapped(() => this.detail.deleteNote(user.userId, habitId, noteId));
  }

  @ApiDoc({
    operationId: 'getHabitActivity',
    summary: 'Activity of a habit',
    description:
      'What happened to the habit, newest first: its creation, check-ins that changed a day ' +
      '(repeats of the same value are left out), schedule changes and notes (when added). ' +
      `Read from the existing records, never stored. Archived habits included. ${PROTECTED_NOTE}`,
    responses: {
      200: { description: 'A page of activity.', schema: habitActivityListSchema },
      400: { description: 'Malformed query or cursor.', schema: validationFailedErrorSchema },
      404: habitNotFound,
    },
  })
  @Get('activity')
  activity(
    @CurrentUser() user: RequestPrincipal,
    @Param('habitId', new ZodValidationPipe(habitIdParamSchema)) habitId: string,
    @Query(new ZodValidationPipe(activityQuerySchema)) query: HabitActivityQuery,
  ): Promise<Paginated<HabitActivityItem>> {
    return mapped(() => this.detail.activity(user.userId, habitId, query));
  }
}
