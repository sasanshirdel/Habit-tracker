import {
  contentDraftSchema,
  contentKindSchema,
  contentSlugSchema,
  type ContentKindValue,
} from '@habit/shared-validation';
import { z } from 'zod';
import { adminReasonSchema } from './admin-billing.schemas.js';

/**
 * Help content administration (backlog P10-10 part 1, ADR-0097) under `/api/v1/admin/content`.
 * Not in the OpenAPI document (ADR-0005). Every write carries a per-attempt UUID `requestKey`
 * (a retry with the same key changes nothing and answers `changed: false`); publish, rollback and
 * unpublish also carry the admin's reason. Text follows the strict text format of
 * `@habit/shared-validation` (no HTML; both languages required).
 */

export const adminContentEntryIdParamSchema = z.uuid();

const version = z.number().int().min(1).max(1_000_000);

/** `POST /admin/content/entries` — a new entry with its first draft (version 1). */
export const adminContentCreateBodySchema = z.strictObject({
  kind: contentKindSchema,
  slug: contentSlugSchema,
  draft: contentDraftSchema,
  requestKey: z.uuid(),
});
export type AdminContentCreateInput = z.output<typeof adminContentCreateBodySchema>;

/** `PUT /admin/content/entries/:id/draft` — create or replace the entry's draft. */
export const adminContentDraftBodySchema = z.strictObject({
  draft: contentDraftSchema,
  requestKey: z.uuid(),
});
export type AdminContentDraftInput = z.output<typeof adminContentDraftBodySchema>;

/** `POST /admin/content/entries/:id/draft/discard`. */
export const adminContentDiscardBodySchema = z.strictObject({ requestKey: z.uuid() });
export type AdminContentDiscardInput = z.output<typeof adminContentDiscardBodySchema>;

/**
 * `POST /admin/content/entries/:id/publish` — publish the draft `version` (the version the admin
 * previewed: a draft saved since then answers 409 `CONFLICT`).
 * `POST /admin/content/entries/:id/rollback` — re-publish the archived `version` as it was.
 */
export const adminContentPublishBodySchema = z.strictObject({
  version,
  reason: adminReasonSchema,
  requestKey: z.uuid(),
});
export type AdminContentPublishInput = z.output<typeof adminContentPublishBodySchema>;

/** `POST /admin/content/entries/:id/unpublish` — hide the entry from customers. */
export const adminContentUnpublishBodySchema = z.strictObject({
  reason: adminReasonSchema,
  requestKey: z.uuid(),
});
export type AdminContentUnpublishInput = z.output<typeof adminContentUnpublishBodySchema>;

export type AdminContentVersionStatus = 'draft' | 'published' | 'archived';

export interface AdminContentVersionView {
  version: number;
  status: AdminContentVersionStatus;
  titleEn: string;
  titleFa: string;
  bodyEn: string;
  bodyFa: string;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
  publishedAt: string | null;
}

export interface AdminContentEntrySummary {
  id: string;
  kind: ContentKindValue;
  slug: string;
  /** The version customers see, or `null` (never published / unpublished). */
  publishedVersion: number | null;
  draftVersion: number | null;
  /** Of the published version, else the draft, else the newest version. */
  titleEn: string;
  titleFa: string;
  sortOrder: number;
  updatedAt: string;
}

export interface AdminContentEntryView {
  id: string;
  kind: ContentKindValue;
  slug: string;
  createdAt: string;
  updatedAt: string;
  publishedVersion: number | null;
  draftVersion: number | null;
  /** Newest first. */
  versions: AdminContentVersionView[];
}

export interface AdminContentWriteResponse {
  /** `false` when the request key was already used (nothing changed this time). */
  changed: boolean;
  entry: AdminContentEntryView;
}
