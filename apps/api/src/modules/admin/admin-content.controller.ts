import { Body, Get, HttpCode, Param, Post, Put } from '@nestjs/common';
import {
  CurrentAdmin,
  RequireAdminPermission,
  type AdminPrincipal,
} from '../../common/auth/index.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { AdminController } from './admin-controller.decorator.js';
import {
  adminContentCreateBodySchema,
  adminContentDiscardBodySchema,
  adminContentDraftBodySchema,
  adminContentEntryIdParamSchema,
  adminContentPublishBodySchema,
  adminContentUnpublishBodySchema,
  type AdminContentCreateInput,
  type AdminContentDiscardInput,
  type AdminContentDraftInput,
  type AdminContentEntrySummary,
  type AdminContentEntryView,
  type AdminContentPublishInput,
  type AdminContentUnpublishInput,
  type AdminContentWriteResponse,
} from './admin-content.schemas.js';
import { AdminContentService, type ContentActor } from './admin-content.service.js';

const entryId = () => Param('entryId', new ZodValidationPipe(adminContentEntryIdParamSchema));

/**
 * Help content administration under `/api/v1/admin/content` (backlog P10-10 part 1, ADR-0097).
 * Not in the OpenAPI document (ADR-0005). Reads need `content.read` (Owner, Super Admin, Content
 * Admin, Support Admin, Read-Only Analyst); drafts need `content.write`; publish, rollback and
 * unpublish need `content.publish` (Owner, Super Admin, Content Admin — ROADMAP decision #76).
 * Every write carries a UUID `requestKey` and is audited with before / after in its transaction;
 * publish / rollback / unpublish carry a reason and make the change visible to customers at once.
 *
 * - `GET entries` — every entry: kind, slug, published / draft version, titles.
 * - `GET entries/:entryId` — one entry with every version's full text (for the fa / en preview).
 * - `POST entries` `{ kind, slug, draft, requestKey }` — a new entry with draft version 1.
 * - `PUT entries/:entryId/draft` `{ draft, requestKey }` — create or replace the draft.
 * - `POST entries/:entryId/draft/discard` `{ requestKey }`.
 * - `POST entries/:entryId/publish` `{ version, reason, requestKey }` — the previewed draft.
 * - `POST entries/:entryId/rollback` `{ version, reason, requestKey }` — an archived version.
 * - `POST entries/:entryId/unpublish` `{ reason, requestKey }`.
 */
@AdminController('content')
export class AdminContentController {
  constructor(private readonly content: AdminContentService) {}

  @RequireAdminPermission('content.read')
  @Get('entries')
  async list(): Promise<{ items: AdminContentEntrySummary[] }> {
    return { items: await this.content.list() };
  }

  @RequireAdminPermission('content.read')
  @Get('entries/:entryId')
  entry(@entryId() id: string): Promise<AdminContentEntryView> {
    return this.content.entry(id);
  }

  @RequireAdminPermission('content.write')
  @Post('entries')
  @HttpCode(200)
  create(
    @Body(new ZodValidationPipe(adminContentCreateBodySchema)) body: AdminContentCreateInput,
    @CurrentAdmin() admin: AdminPrincipal,
  ): Promise<AdminContentWriteResponse> {
    return this.content.create(actorOf(admin), body);
  }

  @RequireAdminPermission('content.write')
  @Put('entries/:entryId/draft')
  saveDraft(
    @entryId() id: string,
    @Body(new ZodValidationPipe(adminContentDraftBodySchema)) body: AdminContentDraftInput,
    @CurrentAdmin() admin: AdminPrincipal,
  ): Promise<AdminContentWriteResponse> {
    return this.content.saveDraft(actorOf(admin), id, body);
  }

  @RequireAdminPermission('content.write')
  @Post('entries/:entryId/draft/discard')
  @HttpCode(200)
  discardDraft(
    @entryId() id: string,
    @Body(new ZodValidationPipe(adminContentDiscardBodySchema)) body: AdminContentDiscardInput,
    @CurrentAdmin() admin: AdminPrincipal,
  ): Promise<AdminContentWriteResponse> {
    return this.content.discardDraft(actorOf(admin), id, body);
  }

  @RequireAdminPermission('content.publish')
  @Post('entries/:entryId/publish')
  @HttpCode(200)
  publish(
    @entryId() id: string,
    @Body(new ZodValidationPipe(adminContentPublishBodySchema)) body: AdminContentPublishInput,
    @CurrentAdmin() admin: AdminPrincipal,
  ): Promise<AdminContentWriteResponse> {
    return this.content.publish(actorOf(admin), id, body);
  }

  @RequireAdminPermission('content.publish')
  @Post('entries/:entryId/rollback')
  @HttpCode(200)
  rollback(
    @entryId() id: string,
    @Body(new ZodValidationPipe(adminContentPublishBodySchema)) body: AdminContentPublishInput,
    @CurrentAdmin() admin: AdminPrincipal,
  ): Promise<AdminContentWriteResponse> {
    return this.content.rollback(actorOf(admin), id, body);
  }

  @RequireAdminPermission('content.publish')
  @Post('entries/:entryId/unpublish')
  @HttpCode(200)
  unpublish(
    @entryId() id: string,
    @Body(new ZodValidationPipe(adminContentUnpublishBodySchema)) body: AdminContentUnpublishInput,
    @CurrentAdmin() admin: AdminPrincipal,
  ): Promise<AdminContentWriteResponse> {
    return this.content.unpublish(actorOf(admin), id, body);
  }
}

function actorOf(admin: AdminPrincipal): ContentActor {
  return { adminId: admin.adminId, sessionId: admin.sessionId, role: admin.role };
}
