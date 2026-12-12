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
import {
  JOURNAL_LIMITS,
  type JournalCalendar,
  type JournalEntry,
  type JournalEntryList,
  type JournalTag,
  type JournalTagList,
} from '@habit/shared-types';
import type {
  JournalCalendarQuery,
  JournalEntryCreateRequest,
  JournalEntryListQuery,
  JournalEntryUpdateRequest,
  JournalExpectedVersionQuery,
  JournalTagRenameRequest,
} from '@habit/shared-validation';
import { CurrentUser, type RequestPrincipal } from '../../common/auth/index.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { ApiDoc, ApiTag, validationFailedErrorSchema } from '../../openapi/index.js';
import { toJournalApiError } from './journal-api.errors.js';
import {
  journalCalendarParamsSchema,
  journalCalendarSchema,
  journalConflictErrorSchema,
  journalCreateBodySchema,
  journalEntryIdParamSchema,
  journalEntryListSchema,
  journalEntrySchema,
  journalExpectedVersionParamsSchema,
  journalListParamsSchema,
  journalNotFoundErrorSchema,
  journalTagIdParamSchema,
  journalTagListSchema,
  journalTagRenameBodySchema,
  journalTagSchema,
  journalUpdateBodySchema,
} from './journal.schemas.js';
import { JournalService } from './journal.service.js';
import { RequiresModule } from '../../common/system/index.js';

const PROTECTED_NOTE =
  'Signed in only; writes also need the CSRF token (ADR-0019). Rate-limit class `default` ' +
  '(per user). Private: another user’s entry or tag answers 404 exactly like a missing one, and ' +
  'journal content is never logged.';

const notFound = { description: 'Not one of yours.', schema: journalNotFoundErrorSchema };
const conflict = { description: 'Conflict.', schema: journalConflictErrorSchema };
const invalid = { description: 'Malformed input.', schema: validationFailedErrorSchema };
const one = (description: string) => ({ description, schema: journalEntrySchema });

async function mapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw toJournalApiError(error);
  }
}

const entryId = () => Param('entryId', new ZodValidationPipe(journalEntryIdParamSchema));
const tagId = () => Param('tagId', new ZodValidationPipe(journalTagIdParamSchema));

/**
 * Journal API (backlog P5-03, ADR-0051) under `/api/v1/journal`. No `@Public`, so the global
 * `AuthGuard` requires a session and, for writes, the CSRF token; every query is owner-scoped.
 */
@ApiTag('Journal', 'Your private journal: entries, tags, search and calendar history.')
@RequiresModule('journal')
@Controller('journal')
export class JournalController {
  constructor(private readonly journal: JournalService) {}

  @ApiDoc({
    operationId: 'listJournalEntries',
    summary: 'Your journal entries',
    description:
      'Newest entry date first. Filters: `q` (words, each matched as a word prefix in the title ' +
      'or body; Persian-aware: Arabic ي/ك and Persian ی/ک, diacritics, ZWNJ and Persian digits ' +
      'match their plain forms), `tag` (a tag id), `from` / `to` (local dates), `mood`. ' +
      `\`limit\` 1..${JOURNAL_LIMITS.listMax} (default ${JOURNAL_LIMITS.listDefault}), \`cursor\` from \`page.nextCursor\`. ${PROTECTED_NOTE}`,
    responses: {
      200: { description: 'A page of entries.', schema: journalEntryListSchema },
      400: invalid,
    },
  })
  @Get('entries')
  list(
    @CurrentUser() user: RequestPrincipal,
    @Query(new ZodValidationPipe(journalListParamsSchema)) query: JournalEntryListQuery,
  ): Promise<JournalEntryList> {
    return mapped(() => this.journal.list(user.userId, query));
  }

  @ApiDoc({
    operationId: 'createJournalEntry',
    summary: 'Write an entry',
    description: `Creates an entry (tags are created by naming them). ${PROTECTED_NOTE}`,
    responses: { 201: one('The new entry.'), 400: invalid, 409: conflict },
  })
  @Post('entries')
  create(
    @CurrentUser() user: RequestPrincipal,
    @Body(new ZodValidationPipe(journalCreateBodySchema)) body: JournalEntryCreateRequest,
  ): Promise<JournalEntry> {
    return mapped(() => this.journal.create(user.userId, body));
  }

  @ApiDoc({
    operationId: 'getJournalEntry',
    summary: 'One entry',
    description: `An entry with its whole body. ${PROTECTED_NOTE}`,
    responses: { 200: one('The entry.'), 404: notFound },
  })
  @Get('entries/:entryId')
  get(@CurrentUser() user: RequestPrincipal, @entryId() id: string): Promise<JournalEntry> {
    return mapped(() => this.journal.get(user.userId, id));
  }

  @ApiDoc({
    operationId: 'updateJournalEntry',
    summary: 'Edit an entry',
    description: `Edits an entry (autosave). ${PROTECTED_NOTE}`,
    responses: { 200: one('The entry.'), 400: invalid, 404: notFound, 409: conflict },
  })
  @Patch('entries/:entryId')
  update(
    @CurrentUser() user: RequestPrincipal,
    @entryId() id: string,
    @Body(new ZodValidationPipe(journalUpdateBodySchema)) body: JournalEntryUpdateRequest,
  ): Promise<JournalEntry> {
    return mapped(() => this.journal.update(user.userId, id, body));
  }

  @ApiDoc({
    operationId: 'deleteJournalEntry',
    summary: 'Delete an entry',
    description:
      'Deletes an entry for good (there is no trash). `?expectedVersion=` (optional): 409 ' +
      `\`VERSION_CONFLICT\` if it changed meanwhile. ${PROTECTED_NOTE}`,
    responses: { 204: { description: 'Deleted.' }, 404: notFound, 409: conflict },
  })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete('entries/:entryId')
  async remove(
    @CurrentUser() user: RequestPrincipal,
    @entryId() id: string,
    @Query(new ZodValidationPipe(journalExpectedVersionParamsSchema))
    query: JournalExpectedVersionQuery,
  ): Promise<void> {
    await mapped(() => this.journal.remove(user.userId, id, query.expectedVersion));
  }

  @ApiDoc({
    operationId: 'getJournalCalendar',
    summary: 'Entries per day',
    description:
      'How many entries each day from `from` to `to` (local dates, at most ' +
      `${JOURNAL_LIMITS.calendarMaxDays} days — a Gregorian or Solar Hijri month view) has. ${PROTECTED_NOTE}`,
    responses: { 200: { description: 'The counts.', schema: journalCalendarSchema }, 400: invalid },
  })
  @Get('calendar')
  calendar(
    @CurrentUser() user: RequestPrincipal,
    @Query(new ZodValidationPipe(journalCalendarParamsSchema)) query: JournalCalendarQuery,
  ): Promise<JournalCalendar> {
    return mapped(() => this.journal.calendar(user.userId, query));
  }
}

/** Journal tags (backlog P5-03, ADR-0051) under `/api/v1/journal/tags`; created by naming them on an entry. */
@ApiTag('Journal tags', 'List, rename and delete the tags of your journal.')
@RequiresModule('journal')
@Controller('journal/tags')
export class JournalTagsController {
  constructor(private readonly journal: JournalService) {}

  @ApiDoc({
    operationId: 'listJournalTags',
    summary: 'Your journal tags',
    description: `Every journal tag of yours, by name, with how many entries carry it. ${PROTECTED_NOTE}`,
    responses: { 200: { description: 'Your tags.', schema: journalTagListSchema } },
  })
  @Get()
  list(@CurrentUser() user: RequestPrincipal): Promise<JournalTagList> {
    return mapped(() => this.journal.listTags(user.userId));
  }

  @ApiDoc({
    operationId: 'renameJournalTag',
    summary: 'Rename a journal tag',
    description: `Renames the tag on every entry carrying it; a name another tag of yours has (case-insensitive) answers 409 \`TAG_NAME_TAKEN\`. ${PROTECTED_NOTE}`,
    responses: {
      200: { description: 'The tag.', schema: journalTagSchema },
      400: invalid,
      404: notFound,
      409: conflict,
    },
  })
  @Patch(':tagId')
  rename(
    @CurrentUser() user: RequestPrincipal,
    @tagId() id: string,
    @Body(new ZodValidationPipe(journalTagRenameBodySchema)) body: JournalTagRenameRequest,
  ): Promise<JournalTag> {
    return mapped(() => this.journal.renameTag(user.userId, id, body));
  }

  @ApiDoc({
    operationId: 'deleteJournalTag',
    summary: 'Delete a journal tag',
    description: `Deletes the tag and removes it from every entry (their versions do not change). ${PROTECTED_NOTE}`,
    responses: { 204: { description: 'Deleted.' }, 404: notFound },
  })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete(':tagId')
  async delete(@CurrentUser() user: RequestPrincipal, @tagId() id: string): Promise<void> {
    await mapped(() => this.journal.deleteTag(user.userId, id));
  }
}
