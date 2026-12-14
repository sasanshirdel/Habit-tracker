import 'reflect-metadata';
import { Body, Controller, Get, Module, Param, Post, Query, type Type } from '@nestjs/common';
import { ModulesContainer, NestFactory } from '@nestjs/core';
import type {
  ApiErrorBody,
  ApiErrorCode,
  HealthResponse,
  PageInfo,
  RateLimitErrorDetails,
  ReadinessErrorDetails,
  ReadinessResponse,
  ValidationErrorDetails,
} from '@habit/shared-types';
import { paginationQuerySchema } from '@habit/shared-validation';
import { beforeAll, describe, expect, expectTypeOf, it } from 'vitest';
import { z } from 'zod';
import { AppModule } from '../app.module.js';
import { API_PREFIX } from '../app.factory.js';
import { ZodValidationPipe } from '../common/validation/zod-validation.pipe.js';
import { apiDocsEnabled } from '../config/env.js';
import {
  healthResponseSchema,
  notReadyErrorSchema,
  readinessErrorDetailsSchema,
  readinessResponseSchema,
} from '../health/health.schemas.js';
import { RateLimit, SkipRateLimit } from '../rate-limit/rate-limit.guard.js';
import { ApiDoc, ApiExclude, ApiTag } from './api-doc.decorator.js';
import {
  apiErrorCodeSchema,
  apiErrorSchema,
  pageInfoSchema,
  paginatedSchema,
  rateLimitErrorDetailsSchema,
  validationErrorDetailsSchema,
} from './common.schemas.js';
import {
  OpenApiGenerationError,
  buildOpenApiDocument,
  toOpenApiPath,
  type OpenApiDocument,
} from './openapi.document.js';
import { validateOpenApiDocument } from './openapi.validate.js';
import { component } from './schema-registry.js';

/** Builds the document for a root module without instantiating anything (Nest preview mode). */
async function documentFor(root: Type<unknown>): Promise<OpenApiDocument> {
  const app = await NestFactory.create(root, { preview: true, logger: false });
  try {
    return buildOpenApiDocument(app.get(ModulesContainer), { basePath: API_PREFIX });
  } finally {
    await app.close();
  }
}

async function problemsFor(...controllers: Type<unknown>[]): Promise<string[]> {
  @Module({ controllers })
  class Root {}
  try {
    await documentFor(Root);
    return [];
  } catch (error) {
    if (error instanceof OpenApiGenerationError) return error.problems;
    throw error;
  }
}

type Op = Record<string, unknown> & {
  parameters?: Record<string, unknown>[];
  responses: Record<string, Record<string, unknown>>;
  requestBody?: Record<string, unknown>;
};
const op = (doc: OpenApiDocument, path: string, method: string): Op =>
  doc.paths[path]![method] as Op;

describe('OpenAPI document of the real app (AppModule)', () => {
  let doc: OpenApiDocument;
  // Built once: the first Nest bootstrap of the whole app is the slow part on a cold runner.
  beforeAll(async () => {
    doc = await documentFor(AppModule);
  }, 30_000);

  it('builds, is structurally valid and documents the health probes and auth routes', () => {
    expect(validateOpenApiDocument(doc)).toEqual([]);
    expect(doc.openapi).toBe('3.1.1');
    expect(doc.servers).toEqual([{ url: '/api/v1', description: expect.any(String) }]);
    expect(Object.keys(doc.paths)).toEqual([
      '/account/deletion',
      '/account/export',
      '/account/plan',
      '/account/preferences',
      '/account/profile',
      '/account/security-events',
      '/account/sessions',
      '/account/sessions/{id}',
      '/account/sessions/revoke-others',
      '/ai/context-preview',
      '/ai/conversations',
      '/ai/conversations/{conversationId}',
      '/ai/conversations/{conversationId}/messages',
      '/ai/goals/{goalId}/breakdown',
      '/ai/plan-drafts/{draftId}',
      '/ai/plan-drafts/{draftId}/apply',
      '/ai/plan-drafts/{draftId}/discard',
      '/ai/planning/week',
      '/ai/settings',
      '/ai/status',
      '/ai/tool-actions',
      '/ai/tool-actions/{actionId}/confirm',
      '/ai/tool-actions/{actionId}/reject',
      '/ai/usage',
      '/analytics/definitions',
      '/analytics/metrics',
      '/auth/account-restore',
      '/auth/login',
      '/auth/logout',
      '/auth/logout-everywhere',
      '/auth/password-reset/confirm',
      '/auth/password-reset/request',
      '/auth/register',
      '/auth/session',
      '/auth/verification/confirm',
      '/auth/verification/resend',
      '/billing/checkout',
      '/billing/checkout/options',
      '/billing/coupons/validate',
      '/billing/payments',
      '/billing/payments/{id}',
      '/billing/portal',
      '/billing/subscription/cancel',
      '/billing/subscription/resume',
      '/captures',
      '/captures/{captureId}',
      '/captures/{captureId}/convert',
      '/captures/{captureId}/discard',
      '/captures/{captureId}/restore',
      '/experiments',
      '/experiments/{experimentId}',
      '/experiments/{experimentId}/cancel',
      '/experiments/{experimentId}/evaluate',
      '/focus/analytics',
      '/focus/sessions',
      '/focus/sessions/{sessionId}/abandon',
      '/focus/sessions/{sessionId}/complete',
      '/focus/sessions/{sessionId}/extend',
      '/focus/sessions/{sessionId}/pause',
      '/focus/sessions/{sessionId}/resume',
      '/focus/settings',
      '/focus/state',
      '/goals',
      '/goals/{goalId}',
      '/goals/{goalId}/archive',
      '/goals/{goalId}/links',
      '/goals/{goalId}/milestones',
      '/goals/{goalId}/milestones/{milestoneId}',
      '/goals/{goalId}/milestones/order',
      '/goals/{goalId}/progress',
      '/goals/{goalId}/progress-entries',
      '/goals/{goalId}/restore',
      '/goals/{goalId}/undelete',
      '/habit-categories',
      '/habit-categories/{categoryId}',
      '/habit-categories/order',
      '/habit-templates',
      '/habits',
      '/habits/{habitId}',
      '/habits/{habitId}/activity',
      '/habits/{habitId}/archive',
      '/habits/{habitId}/check-ins',
      '/habits/{habitId}/metrics',
      '/habits/{habitId}/notes',
      '/habits/{habitId}/notes/{noteId}',
      '/habits/{habitId}/restore',
      '/habits/{habitId}/schedule-changes',
      '/habits/{habitId}/statuses',
      '/habits/{habitId}/undelete',
      '/habits/from-templates',
      '/habits/order',
      '/habits/week',
      '/health',
      '/health/ready',
      '/help',
      '/insights',
      '/journal/calendar',
      '/journal/entries',
      '/journal/entries/{entryId}',
      '/journal/tags',
      '/journal/tags/{tagId}',
      '/notification-preferences',
      '/notifications',
      '/notifications/{notificationId}',
      '/notifications/{notificationId}/read',
      '/notifications/read-all',
      '/notifications/unread-count',
      '/notifications/unsubscribe',
      '/planner',
      '/planner/availability',
      '/planner/blocks',
      '/planner/blocks/{blockId}',
      '/planner/suggestions',
      '/planner/suggestions/apply',
      '/plans',
      '/push/public-key',
      '/push/subscriptions',
      '/push/subscriptions/{subscriptionId}',
      '/push/subscriptions/unsubscribe',
      '/recommendations',
      '/recommendations/{recommendationId}/transition',
      '/recommendations/sync',
      '/reviews',
      '/reviews/{reviewId}',
      '/reviews/{reviewId}/complete',
      '/reviews/generated',
      '/reviews/generated/{generatedReviewId}',
      '/reviews/preview',
      '/support/tickets',
      '/support/tickets/{ticketId}',
      '/support/tickets/{ticketId}/messages',
      '/system/status',
      '/task-tags',
      '/task-tags/{tagId}',
      '/tasks',
      '/tasks/{taskId}',
      '/tasks/{taskId}/archive',
      '/tasks/{taskId}/checklist',
      '/tasks/{taskId}/checklist/{itemId}',
      '/tasks/{taskId}/checklist/order',
      '/tasks/{taskId}/restore',
      '/tasks/{taskId}/undelete',
      '/tasks/recurrence-preview',
      '/wellbeing/records',
      '/wellbeing/records/{recordId}',
      '/wellbeing/settings',
      '/wellbeing/summary',
    ]);
    expect(op(doc, '/health', 'get').operationId).toBe('getLiveness');
    expect(op(doc, '/health/ready', 'get').operationId).toBe('getReadiness');
    // P7-01 (ADR-0061): AI availability only — no AI operation is exposed to clients yet.
    expect(op(doc, '/ai/status', 'get').operationId).toBe('getAiStatus');
    // P7-02 (ADR-0062): the signed-in user's AI usage against their limits.
    expect(op(doc, '/ai/usage', 'get').operationId).toBe('getAiUsage');
    // P7-03 (ADR-0063): the AI coach — opt-in, "what the coach sees", conversations, messages.
    expect(op(doc, '/ai/settings', 'put').operationId).toBe('saveAiSettings');
    expect(op(doc, '/ai/context-preview', 'get').operationId).toBe('getAiContextPreview');
    expect(op(doc, '/ai/conversations', 'delete').operationId).toBe('deleteAllAiConversations');
    const send = op(doc, '/ai/conversations/{conversationId}/messages', 'post');
    expect(send.operationId).toBe('sendAiMessage');
    expect(Object.keys(send.responses)).toEqual(
      expect.arrayContaining(['201', '400', '401', '403', '404', '409', '422', '429', '503']),
    );
    // P7-04 (ADR-0064): the coach's tool actions — list, confirm (runs once), reject.
    expect(op(doc, '/ai/tool-actions', 'get').operationId).toBe('listAiToolActions');
    const confirm = op(doc, '/ai/tool-actions/{actionId}/confirm', 'post');
    expect(confirm.operationId).toBe('confirmAiToolAction');
    expect(Object.keys(confirm.responses)).toEqual(
      expect.arrayContaining(['200', '400', '401', '403', '404', '409']),
    );
    expect(op(doc, '/ai/tool-actions/{actionId}/reject', 'post').operationId).toBe(
      'rejectAiToolAction',
    );
    expect(doc.tags.map((t) => t.name)).toEqual([
      'Account',
      'AI',
      'AI coach',
      'Analytics',
      'Auth',
      'Billing',
      'Captures',
      'Coupons',
      'Experiments',
      'Focus',
      'Generated reviews',
      'Goal links',
      'Goal progress',
      'Goals',
      'Habit categories',
      'Habit check-ins',
      'Habit metrics',
      'Habit notes and activity',
      'Habit templates',
      'Habits',
      'Health',
      'Help',
      'Insights',
      'Journal',
      'Journal tags',
      'Notifications',
      'Planner',
      'Plans',
      'Privacy',
      'Profile',
      'Push',
      'Recommendations',
      'Reviews',
      'Support',
      'System',
      'Task tags',
      'Tasks',
      'Wellbeing',
    ]);
    // P2-07: profile and preferences are read with GET and changed with PATCH.
    expect(op(doc, '/account/profile', 'patch').operationId).toBe('updateProfile');
    expect(op(doc, '/account/preferences', 'patch').operationId).toBe('updatePreferences');
    // P2-10: export and deletion are CSRF-protected POSTs; restore is public.
    expect(op(doc, '/account/export', 'post').operationId).toBe('exportUserData');
    expect(op(doc, '/account/deletion', 'post').operationId).toBe('deleteAccount');
    expect(op(doc, '/auth/account-restore', 'post').operationId).toBe('restoreAccount');
    // P3-04: check-ins are CSRF-protected POSTs, statuses a GET with a date range.
    expect(op(doc, '/habits/{habitId}/check-ins', 'post').operationId).toBe('checkInHabit');
    expect(op(doc, '/habits/{habitId}/statuses', 'get').operationId).toBe('getHabitStatuses');
    // P3-05: metrics are a GET with an optional window (ADR-0034).
    expect(op(doc, '/habits/{habitId}/metrics', 'get').operationId).toBe('getHabitMetrics');
    // P3-06: the habits and categories API (ADR-0032) — every operation, by method.
    const habitOps: [string, 'get' | 'post' | 'patch' | 'put' | 'delete', string][] = [
      ['/habits', 'get', 'listHabits'],
      ['/habits', 'post', 'createHabit'],
      ['/habits/order', 'put', 'reorderHabits'],
      ['/habits/week', 'get', 'getHabitWeek'],
      ['/habits/{habitId}', 'get', 'getHabit'],
      ['/habits/{habitId}', 'patch', 'updateHabit'],
      ['/habits/{habitId}', 'delete', 'deleteHabit'],
      ['/habits/{habitId}/archive', 'post', 'archiveHabit'],
      ['/habits/{habitId}/restore', 'post', 'restoreHabit'],
      ['/habits/{habitId}/undelete', 'post', 'undeleteHabit'],
      ['/habits/{habitId}/schedule-changes', 'post', 'changeHabitSchedule'],
      // P3-09: notes and activity of the habit detail page (ADR-0037).
      ['/habits/{habitId}/notes', 'get', 'listHabitNotes'],
      ['/habits/{habitId}/notes', 'post', 'createHabitNote'],
      ['/habits/{habitId}/notes/{noteId}', 'patch', 'updateHabitNote'],
      ['/habits/{habitId}/notes/{noteId}', 'delete', 'deleteHabitNote'],
      ['/habits/{habitId}/activity', 'get', 'getHabitActivity'],
      // P3-10: the template library and the batch add (ADR-0038).
      ['/habit-templates', 'get', 'listHabitTemplates'],
      ['/habits/from-templates', 'post', 'createHabitsFromTemplates'],
      ['/habit-categories', 'get', 'listHabitCategories'],
      ['/habit-categories', 'post', 'createHabitCategory'],
      ['/habit-categories/order', 'put', 'reorderHabitCategories'],
      ['/habit-categories/{categoryId}', 'patch', 'updateHabitCategory'],
      ['/habit-categories/{categoryId}', 'delete', 'deleteHabitCategory'],
    ];
    // P4-01: the goals API (ADR-0039).
    const goalOps: [string, 'get' | 'post' | 'patch' | 'put' | 'delete', string][] = [
      ['/goals', 'get', 'listGoals'],
      ['/goals', 'post', 'createGoal'],
      ['/goals/{goalId}', 'get', 'getGoal'],
      ['/goals/{goalId}', 'patch', 'updateGoal'],
      ['/goals/{goalId}', 'delete', 'deleteGoal'],
      ['/goals/{goalId}/archive', 'post', 'archiveGoal'],
      ['/goals/{goalId}/restore', 'post', 'restoreGoal'],
      ['/goals/{goalId}/undelete', 'post', 'undeleteGoal'],
      // P4-02: milestones and progress (ADR-0041).
      ['/goals/{goalId}/progress', 'get', 'getGoalProgress'],
      ['/goals/{goalId}/progress-entries', 'post', 'addGoalProgressEntry'],
      ['/goals/{goalId}/milestones', 'post', 'addGoalMilestone'],
      ['/goals/{goalId}/milestones/order', 'put', 'reorderGoalMilestones'],
      ['/goals/{goalId}/milestones/{milestoneId}', 'patch', 'updateGoalMilestone'],
      ['/goals/{goalId}/milestones/{milestoneId}', 'delete', 'deleteGoalMilestone'],
      // P4-03: links to habits and tasks (ADR-0042).
      ['/goals/{goalId}/links', 'get', 'getGoalLinks'],
    ];
    // P4-04: the tasks API (ADR-0040).
    const taskOps: [string, 'get' | 'post' | 'patch' | 'put' | 'delete', string][] = [
      ['/tasks', 'get', 'listTasks'],
      ['/tasks', 'post', 'createTask'],
      ['/tasks/{taskId}', 'get', 'getTask'],
      ['/tasks/{taskId}', 'patch', 'updateTask'],
      ['/tasks/{taskId}', 'delete', 'deleteTask'],
      ['/tasks/{taskId}/archive', 'post', 'archiveTask'],
      ['/tasks/{taskId}/restore', 'post', 'restoreTask'],
      ['/tasks/{taskId}/undelete', 'post', 'undeleteTask'],
      ['/tasks/{taskId}/checklist', 'post', 'addTaskChecklistItem'],
      ['/tasks/{taskId}/checklist/order', 'put', 'reorderTaskChecklist'],
      ['/tasks/{taskId}/checklist/{itemId}', 'patch', 'updateTaskChecklistItem'],
      ['/tasks/{taskId}/checklist/{itemId}', 'delete', 'deleteTaskChecklistItem'],
      ['/tasks/recurrence-preview', 'post', 'previewTaskRecurrence'],
      ['/task-tags', 'get', 'listTaskTags'],
      ['/task-tags/{tagId}', 'patch', 'renameTaskTag'],
      ['/task-tags/{tagId}', 'delete', 'deleteTaskTag'],
      ['/planner', 'get', 'getPlanner'],
      ['/planner/blocks', 'post', 'createPlannerBlock'],
      ['/planner/blocks/{blockId}', 'patch', 'updatePlannerBlock'],
      ['/planner/blocks/{blockId}', 'delete', 'deletePlannerBlock'],
      ['/planner/availability', 'get', 'getPlannerAvailability'],
      ['/planner/availability', 'put', 'putPlannerAvailability'],
      ['/planner/suggestions', 'get', 'getPlannerSuggestions'],
      ['/planner/suggestions/apply', 'post', 'applyPlannerSuggestions'],
      ['/reviews/preview', 'get', 'previewReview'],
      ['/reviews', 'get', 'listReviews'],
      ['/reviews', 'put', 'saveReview'],
      ['/reviews/{reviewId}', 'get', 'getReview'],
      ['/reviews/{reviewId}', 'delete', 'deleteReview'],
      ['/reviews/{reviewId}/complete', 'post', 'completeReview'],
      // P6-06 (ADR-0060): generated weekly and monthly reviews.
      ['/reviews/generated', 'get', 'listGeneratedReviews'],
      ['/reviews/generated/{generatedReviewId}', 'get', 'getGeneratedReview'],
      ['/focus/settings', 'get', 'getFocusSettings'],
      ['/focus/settings', 'put', 'putFocusSettings'],
      ['/focus/state', 'get', 'getFocusState'],
      ['/focus/analytics', 'get', 'getFocusAnalytics'],
      ['/focus/sessions', 'get', 'listFocusSessions'],
      ['/focus/sessions', 'post', 'startFocusSession'],
      ['/focus/sessions/{sessionId}/pause', 'post', 'pauseFocusSession'],
      ['/focus/sessions/{sessionId}/resume', 'post', 'resumeFocusSession'],
      ['/focus/sessions/{sessionId}/extend', 'post', 'extendFocusSession'],
      ['/focus/sessions/{sessionId}/complete', 'post', 'completeFocusSession'],
      ['/focus/sessions/{sessionId}/abandon', 'post', 'abandonFocusSession'],
      // P5-03 (ADR-0051): the journal.
      ['/journal/entries', 'get', 'listJournalEntries'],
      ['/journal/entries', 'post', 'createJournalEntry'],
      ['/journal/entries/{entryId}', 'get', 'getJournalEntry'],
      ['/journal/entries/{entryId}', 'patch', 'updateJournalEntry'],
      ['/journal/entries/{entryId}', 'delete', 'deleteJournalEntry'],
      ['/journal/calendar', 'get', 'getJournalCalendar'],
      ['/journal/tags', 'get', 'listJournalTags'],
      ['/journal/tags/{tagId}', 'patch', 'renameJournalTag'],
      ['/journal/tags/{tagId}', 'delete', 'deleteJournalTag'],
      // P5-04 (ADR-0052): quick capture.
      ['/captures', 'get', 'listCaptures'],
      ['/captures', 'post', 'createCapture'],
      ['/captures/{captureId}', 'get', 'getCapture'],
      ['/captures/{captureId}', 'patch', 'updateCapture'],
      ['/captures/{captureId}', 'delete', 'deleteCapture'],
      ['/captures/{captureId}/convert', 'post', 'convertCapture'],
      ['/captures/{captureId}/discard', 'post', 'discardCapture'],
      // P6-01 (ADR-0055): the metric registry.
      ['/analytics/definitions', 'get', 'listAnalyticsDefinitions'],
      ['/analytics/metrics', 'get', 'getAnalyticsMetrics'],
      // P6-03 (ADR-0057): insights, computed on read.
      ['/insights', 'get', 'listInsights'],
      // P6-04 (ADR-0058): the recommendation lifecycle.
      ['/recommendations', 'get', 'listRecommendations'],
      ['/recommendations/sync', 'post', 'syncRecommendations'],
      ['/recommendations/{recommendationId}/transition', 'post', 'transitionRecommendation'],
      // P6-05 (ADR-0059): improvement experiments.
      ['/experiments', 'get', 'listExperiments'],
      ['/experiments', 'post', 'createExperiment'],
      ['/experiments/{experimentId}', 'get', 'getExperiment'],
      ['/experiments/{experimentId}', 'patch', 'updateExperiment'],
      ['/experiments/{experimentId}/cancel', 'post', 'cancelExperiment'],
      ['/experiments/{experimentId}/evaluate', 'post', 'evaluateExperiment'],
      ['/captures/{captureId}/restore', 'post', 'restoreCapture'],
      // P5-05 (ADR-0053): wellbeing check-ins.
      ['/wellbeing/settings', 'get', 'getWellbeingSettings'],
      ['/wellbeing/settings', 'put', 'saveWellbeingSettings'],
      ['/wellbeing/records', 'get', 'listMoodRecords'],
      ['/wellbeing/records', 'post', 'createMoodRecord'],
      ['/wellbeing/records', 'delete', 'deleteAllMoodRecords'],
      ['/wellbeing/records/{recordId}', 'patch', 'updateMoodRecord'],
      ['/wellbeing/records/{recordId}', 'delete', 'deleteMoodRecord'],
      ['/wellbeing/summary', 'get', 'getWellbeingSummary'],
      // P8-04 (ADR-0070): in-app notifications and preferences.
      ['/notifications', 'get', 'listNotifications'],
      ['/notifications/unread-count', 'get', 'getNotificationUnreadCount'],
      ['/notifications/read-all', 'post', 'markAllNotificationsRead'],
      ['/notifications/{notificationId}/read', 'post', 'markNotificationRead'],
      ['/notifications/{notificationId}', 'delete', 'dismissNotification'],
      ['/notification-preferences', 'get', 'getNotificationPreferences'],
      ['/notification-preferences', 'put', 'saveNotificationPreferences'],
      // P8-06 (ADR-0072): public unsubscribe links of notification emails.
      ['/notifications/unsubscribe', 'get', 'checkEmailUnsubscribe'],
      ['/notifications/unsubscribe', 'post', 'emailUnsubscribe'],
      // P8-05 (ADR-0071): Web Push subscriptions.
      ['/push/public-key', 'get', 'getPushPublicKey'],
      ['/push/subscriptions', 'get', 'listPushSubscriptions'],
      ['/push/subscriptions', 'post', 'savePushSubscription'],
      ['/push/subscriptions/unsubscribe', 'post', 'unsubscribePush'],
      ['/push/subscriptions/{subscriptionId}', 'delete', 'deletePushSubscription'],
    ];
    for (const [path, method, operationId] of [...habitOps, ...goalOps, ...taskOps]) {
      expect(op(doc, path, method).operationId).toBe(operationId);
    }
  });

  it('references the response components and keeps only reachable ones', () => {
    const ready = op(doc, '/health/ready', 'get');
    expect(ready.responses['200']!.content).toEqual({
      'application/json': { schema: { $ref: '#/components/schemas/ReadinessResponse' } },
    });
    expect(ready.responses['503']!.content).toEqual({
      'application/json': { schema: { $ref: '#/components/schemas/NotReadyError' } },
    });
    expect(Object.keys(doc.components.schemas)).toEqual([
      'AccountDeletionResponse',
      'AccountPlan',
      'AccountRestoreResponse',
      'AccountSession',
      'AccountSessionList',
      'AiBreakdownMilestone',
      'AiBreakdownTask',
      'AiCoachConflictError',
      'AiCoachForbiddenError',
      'AiCoachTooManyError',
      'AiCoachUnavailableError',
      'AiContentBlockedError',
      'AiContextPreview',
      'AiContextSection',
      'AiContextSources',
      'AiConversationBulkDelete',
      'AiConversationDetail',
      'AiConversationList',
      'AiConversationMessage',
      'AiConversationNotFoundError',
      'AiConversationSummary',
      'AiGoalBreakdown',
      'AiInvalidOutputError',
      'AiMessageExchange',
      'AiPlanApplyResult',
      'AiPlanConflictError',
      'AiPlanDraft',
      'AiPlanNotFoundError',
      'AiRefusedToolCall',
      'AiSettings',
      'AiStatus',
      'AiToolAction',
      'AiToolActionConflictError',
      'AiToolActionList',
      'AiToolActionNotFoundError',
      'AiUsage',
      'AiUsageAmount',
      'AiUsagePeriod',
      'AiWeekPlan',
      'AiWeekPlanBlock',
      'AnalyticsDefinitions',
      'AnalyticsMetrics',
      'ApiError',
      'ApiErrorCode',
      'AuthenticatedUser',
      'BillingPayment',
      'BillingPaymentList',
      'BillingPortalSession',
      'Capture',
      'CaptureConflictError',
      'CaptureConversion',
      'CaptureList',
      'CaptureNotFoundError',
      'CatalogPlan',
      'CheckInConflictError',
      'CheckInRefusedError',
      'CheckoutConflictError',
      'CheckoutOptions',
      'CheckoutStarted',
      'CheckoutUnprocessableError',
      'ClientDescription',
      'CouponInvalidError',
      'CouponQuote',
      'CsrfFailedError',
      'DependencyStatus',
      'EmailUnsubscribeInvalidError',
      'EmailUnsubscribeResult',
      'EmailVerifiedResponse',
      'EntitlementErrorDetails',
      'EntitlementForbiddenError',
      'Experiment',
      'ExperimentConflictError',
      'ExperimentList',
      'ExperimentNotFoundError',
      'FocusAnalytics',
      'FocusConflictError',
      'FocusNotFoundError',
      'FocusSession',
      'FocusSessionList',
      'FocusSettings',
      'FocusState',
      'GeneratedReview',
      'GeneratedReviewList',
      'GeneratedReviewNotFoundError',
      'GeneratedReviewPayload',
      'Goal',
      'GoalChildNotFoundError',
      'GoalConflictError',
      'GoalLinkedHabit',
      'GoalLinkedTask',
      'GoalLinks',
      'GoalList',
      'GoalMilestone',
      'GoalNotFoundError',
      'GoalProgress',
      'GoalProgressConflictError',
      'GoalProgressEntry',
      'GoalProgressPoint',
      'GoalProgressRefusedError',
      'GoalProgressSummary',
      'GoalRef',
      'Habit',
      'HabitActivityItem',
      'HabitActivityList',
      'HabitBatchConflictError',
      'HabitBatchOutcome',
      'HabitCategory',
      'HabitCategoryConflictError',
      'HabitCategoryList',
      'HabitCategoryNotFoundError',
      'HabitCategoryOrder',
      'HabitCheckIn',
      'HabitCheckInResult',
      'HabitCompletionSummary',
      'HabitConflictError',
      'HabitConsistencyBucket',
      'HabitDayProgress',
      'HabitDayStatus',
      'HabitDetail',
      'HabitList',
      'HabitMetrics',
      'HabitNotFoundError',
      'HabitNote',
      'HabitNoteConflictError',
      'HabitNoteList',
      'HabitNoteNotFoundError',
      'HabitNoteRefusedError',
      'HabitOccurrenceRecord',
      'HabitOrCategoryNotFoundError',
      'HabitOrder',
      'HabitPeriodStatus',
      'HabitScheduleChange',
      'HabitScheduleChangeOutcome',
      'HabitScheduleConflictError',
      'HabitScheduleVersion',
      'HabitStatusRange',
      'HabitStreak',
      'HabitStreakRun',
      'HabitTemplate',
      'HabitTemplateCategory',
      'HabitTemplateLibrary',
      'HabitWeek',
      'HabitWeekRow',
      'HabitWeekSummary',
      'HealthResponse',
      'HelpContentResponse',
      'IdempotencyKeyReusedError',
      'Insights',
      'InvalidCredentialsError',
      'InvalidTokenError',
      'JournalCalendar',
      'JournalConflictError',
      'JournalEntry',
      'JournalEntryList',
      'JournalEntrySummary',
      'JournalNotFoundError',
      'JournalTag',
      'JournalTagList',
      'LoginResponse',
      'MoodRecord',
      'MoodRecordList',
      'NotFoundError',
      'NotReadyError',
      'Notification',
      'NotificationList',
      'NotificationNotFoundError',
      'NotificationPreferences',
      'NotificationReadAll',
      'NotificationUnreadCount',
      'PageInfo',
      'PasswordResetAcceptedResponse',
      'PasswordResetResponse',
      'PlanCatalog',
      'PlanEntitlement',
      'PlanPrice',
      'PlannerAvailability',
      'PlannerBlock',
      'PlannerConflictError',
      'PlannerNotFoundError',
      'PlannerSuggestionConflictError',
      'PlannerSuggestions',
      'PlannerSuggestionsApplied',
      'PlannerTaskRef',
      'PlannerView',
      'PushDevice',
      'PushDeviceList',
      'PushPublicKey',
      'PushSubscriptionNotFoundError',
      'RateLimitErrorDetails',
      'RateLimitedError',
      'ReadinessChecks',
      'ReadinessErrorDetails',
      'ReadinessResponse',
      'ReauthenticationFailedError',
      'Recommendation',
      'RecommendationConflictError',
      'RecommendationList',
      'RecommendationNotFoundError',
      'RecommendationSync',
      'RecurrencePreview',
      'RecurrenceRule',
      'RegistrationAcceptedResponse',
      'Review',
      'ReviewConflictError',
      'ReviewList',
      'ReviewMetrics',
      'ReviewNotFoundError',
      'ReviewPreview',
      'RevokeOtherSessionsResponse',
      'SecurityEvent',
      'SecurityEventList',
      'SessionResponse',
      'SupportMessage',
      'SupportTicket',
      'SupportTicketList',
      'SupportTicketSummary',
      'SystemStatusResponse',
      'Task',
      'TaskConflictError',
      'TaskList',
      'TaskNotFoundError',
      'TaskRecurrence',
      'TaskReminder',
      'TaskTag',
      'TaskTagList',
      'UnauthenticatedError',
      'UserDataExport',
      'UserPreferences',
      'UserProfile',
      'ValidationErrorDetails',
      'ValidationFailedError',
      'ValidationIssue',
      'VerificationEmailAcceptedResponse',
      'WellbeingBulkDelete',
      'WellbeingConflictError',
      'WellbeingDisabledError',
      'WellbeingNotFoundError',
      'WellbeingSettings',
      'WellbeingSummary',
    ]);
    // Unused components are pruned; PageInfo is reachable since the P2-08 lists.
    expect(doc.components.schemas.PageInfo).toBeDefined();
  });

  it('declares the session cookie and CSRF header and states security on every operation (P2-03)', () => {
    expect(doc.components.securitySchemes).toEqual({
      sessionCookie: expect.objectContaining({
        type: 'apiKey',
        in: 'cookie',
        name: '__Host-session',
      }),
      csrfToken: expect.objectContaining({ type: 'apiKey', in: 'header', name: 'X-CSRF-Token' }),
    });
    // Public: explicitly no security; unsafe public routes still document the origin check.
    for (const [path, method] of [
      ['/health', 'get'],
      ['/health/ready', 'get'],
      ['/auth/register', 'post'],
      ['/auth/login', 'post'],
    ] as const) {
      expect(op(doc, path, method).security).toEqual([]);
    }
    expect(op(doc, '/health', 'get').responses['401']).toBeUndefined();
    expect(op(doc, '/auth/login', 'post').responses['403']!.content).toEqual({
      'application/json': { schema: { $ref: '#/components/schemas/CsrfFailedError' } },
    });
    expect(op(doc, '/health', 'get').responses['403']).toBeUndefined();
    // Optional session: anonymous or cookie + CSRF header.
    expect(op(doc, '/auth/logout', 'post').security).toEqual([
      {},
      { sessionCookie: [], csrfToken: [] },
    ]);
    // Protected: cookie (+ CSRF header on unsafe methods), 401 documented.
    expect(op(doc, '/auth/session', 'get').security).toEqual([{ sessionCookie: [] }]);
    expect(op(doc, '/auth/session', 'get').responses['403']).toBeUndefined();
    expect(op(doc, '/auth/logout-everywhere', 'post').security).toEqual([
      { sessionCookie: [], csrfToken: [] },
    ]);
    for (const [path, method] of [
      ['/auth/session', 'get'],
      ['/auth/logout-everywhere', 'post'],
    ] as const) {
      expect(op(doc, path, method).responses['401']!.content).toEqual({
        'application/json': { schema: { $ref: '#/components/schemas/UnauthenticatedError' } },
      });
    }
  });

  it('documents probes as exempt from rate limiting (no 429, no rate-limit headers)', () => {
    for (const path of ['/health', '/health/ready']) {
      const o = op(doc, path, 'get');
      expect(o.responses['429']).toBeUndefined();
      expect(o['x-rate-limit']).toBeUndefined();
      expect(o.responses['200']!.headers).toEqual({
        'x-request-id': { $ref: '#/components/headers/RequestId' },
      });
      expect(o.responses.default!.content).toEqual({
        'application/json': { schema: { $ref: '#/components/schemas/ApiError' } },
      });
    }
  });

  it('documents response objects as open (adding a field is compatible) and enum codes', () => {
    const health = doc.components.schemas.HealthResponse!;
    expect(health.additionalProperties).toBeUndefined();
    expect(health.required).toEqual(['status', 'uptimeSeconds', 'timestamp']);
    expect(doc.components.schemas.ApiErrorCode!.enum).toContain('NOT_READY');
    // No JSON Schema keywords that clash with OpenAPI 3.1 embedding.
    const text = JSON.stringify(doc);
    expect(text).not.toContain('"$schema"');
    expect(text).not.toContain('"$id"');
    expect(text).not.toContain('#/$defs/');
  });

  it('never leaks configuration or connection details', () => {
    const text = JSON.stringify(doc);
    for (const fragment of ['127.0.0.1', 'postgresql://', 'redis://', 'unreachable', 'localhost']) {
      expect(text).not.toContain(fragment);
    }
  });
});

describe('contract schemas mirror @habit/shared-types exactly', () => {
  it('has identical types (compile-time) and accepts representative values', () => {
    expectTypeOf<z.output<typeof healthResponseSchema>>().toEqualTypeOf<HealthResponse>();
    expectTypeOf<z.output<typeof readinessResponseSchema>>().toEqualTypeOf<ReadinessResponse>();
    expectTypeOf<
      z.output<typeof readinessErrorDetailsSchema>
    >().toEqualTypeOf<ReadinessErrorDetails>();
    expectTypeOf<z.output<typeof apiErrorCodeSchema>>().toEqualTypeOf<ApiErrorCode>();
    expectTypeOf<
      z.output<typeof validationErrorDetailsSchema>
    >().toEqualTypeOf<ValidationErrorDetails>();
    expectTypeOf<
      z.output<typeof rateLimitErrorDetailsSchema>
    >().toEqualTypeOf<RateLimitErrorDetails>();
    expectTypeOf<z.output<typeof pageInfoSchema>>().toEqualTypeOf<PageInfo>();
    // The generic envelope narrows `code` to the known codes; it must stay assignable to the
    // shared (string-coded) body the web app reads.
    expectTypeOf<z.output<typeof apiErrorSchema>>().toExtend<ApiErrorBody>();

    const notReady = {
      error: {
        code: 'NOT_READY',
        message: 'Service not ready.',
        details: { checks: { database: 'down', redis: 'up' } },
        requestId: 'req-12345678',
      },
    };
    expect(notReadyErrorSchema.parse(notReady)).toEqual(notReady);
  });
});

// ---- Generator behaviour on purpose-built controllers ----------------------------------------

const itemSchema = component(z.strictObject({ id: z.uuid(), name: z.string() }), {
  id: 'TestItem',
});
const listQuery = paginationQuerySchema.extend({
  status: z.enum(['active', 'archived']).optional().meta({ description: 'Filter by status.' }),
});
const idParams = z.strictObject({ id: z.uuid() });
const createBody = z.strictObject({ name: z.string().min(1).max(100) });

@ApiTag('Items')
@Controller('items')
class ItemsController {
  @ApiDoc({
    operationId: 'listItems',
    summary: 'List items',
    responses: { 200: { description: 'A page of items.', schema: paginatedSchema(itemSchema) } },
  })
  @Get()
  list(@Query(new ZodValidationPipe(listQuery)) _query: unknown): void {}

  @ApiDoc({
    operationId: 'getItem',
    summary: 'Get an item',
    responses: { 200: { description: 'The item.', schema: itemSchema } },
  })
  @Get(':id')
  get(@Param(new ZodValidationPipe(idParams)) _params: unknown): void {}

  @RateLimit('auth')
  @ApiDoc({
    operationId: 'createItem',
    summary: 'Create an item',
    responses: { 201: { description: 'Created.', schema: itemSchema } },
  })
  @Post()
  create(@Body(new ZodValidationPipe(createBody)) _body: unknown): void {}
}

describe('generator', () => {
  @Module({ controllers: [ItemsController] })
  class ItemsModule {}

  it('documents query parameters from the zod pipe, with required flags and descriptions', async () => {
    const doc = await documentFor(ItemsModule);
    expect(validateOpenApiDocument(doc)).toEqual([]);
    const list = op(doc, '/items', 'get');
    expect(list.parameters).toEqual([
      {
        name: 'limit',
        in: 'query',
        required: false,
        schema: { default: 20, type: 'integer', minimum: 1, maximum: 100 },
      },
      {
        name: 'cursor',
        in: 'query',
        required: false,
        schema: { type: 'string', minLength: 1, maxLength: 512 },
      },
      {
        name: 'status',
        in: 'query',
        required: false,
        description: 'Filter by status.',
        schema: { type: 'string', enum: ['active', 'archived'] },
      },
    ]);
    expect(list.responses['400']!.content).toEqual({
      'application/json': { schema: { $ref: '#/components/schemas/ValidationFailedError' } },
    });
  });

  it('documents path parameters and converts :id to {id}', async () => {
    const doc = await documentFor(ItemsModule);
    const get = op(doc, '/items/{id}', 'get');
    expect(get.parameters).toEqual([
      {
        name: 'id',
        in: 'path',
        required: true,
        schema: expect.objectContaining({ type: 'string', format: 'uuid' }),
      },
    ]);
  });

  it('documents JSON bodies from the input side of the schema', async () => {
    const doc = await documentFor(ItemsModule);
    const create = op(doc, '/items', 'post');
    expect(create.requestBody).toEqual({
      required: true,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            properties: { name: { type: 'string', minLength: 1, maxLength: 100 } },
            required: ['name'],
            additionalProperties: false,
          },
        },
      },
    });
  });

  it('adds 429 with Retry-After and rate-limit headers, and 503 for fail-closed classes', async () => {
    const doc = await documentFor(ItemsModule);
    const create = op(doc, '/items', 'post');
    expect(create['x-rate-limit']).toEqual([
      { policy: 'default', limit: 300, windowSeconds: 60 },
      { policy: 'auth', limit: 10, windowSeconds: 300 },
    ]);
    expect(create.responses['429']!.headers).toMatchObject({
      'Retry-After': { $ref: '#/components/headers/RetryAfter' },
      'RateLimit-Limit': { $ref: '#/components/headers/RateLimitLimit' },
    });
    expect(create.responses['201']!.headers).toHaveProperty('RateLimit-Remaining');
    expect(create.responses['503']).toBeDefined();
    // The default-only list route fails open: no 503.
    expect(op(doc, '/items', 'get').responses['503']).toBeUndefined();
  });

  it('references registered components from inline response schemas', async () => {
    const doc = await documentFor(ItemsModule);
    const schema = (
      op(doc, '/items', 'get').responses['200']!.content as Record<string, { schema: unknown }>
    )['application/json']!.schema;
    expect(schema).toEqual({
      type: 'object',
      properties: {
        data: { type: 'array', items: { $ref: '#/components/schemas/TestItem' } },
        page: { $ref: '#/components/schemas/PageInfo' },
      },
      required: ['data', 'page'],
    });
    expect(Object.keys(doc.components.schemas)).toEqual(
      expect.arrayContaining(['TestItem', 'PageInfo', 'RateLimitedError', 'ValidationFailedError']),
    );
  });

  it('refuses an undocumented route', async () => {
    @Controller('undocumented')
    class Undocumented {
      @Get()
      get(): void {}
    }
    expect(await problemsFor(Undocumented)).toEqual([
      'Undocumented.get: GET /undocumented has no @ApiDoc().',
    ]);
  });

  it('refuses input that is not validated by a zod pipe', async () => {
    @Controller('raw')
    class Raw {
      @ApiDoc({ operationId: 'raw', summary: 'Raw', responses: { 204: { description: 'Done.' } } })
      @Post()
      post(@Body() _body: unknown): void {}
    }
    expect(await problemsFor(Raw)).toEqual([
      'Raw.post: body input without a ZodValidationPipe (ADR-0009)',
    ]);
  });

  it('refuses a path parameter without a schema', async () => {
    @Controller('things')
    class Things {
      @ApiDoc({
        operationId: 'getThing',
        summary: 'Thing',
        responses: { 200: { description: 'Ok.' } },
      })
      @Get(':id')
      get(): void {}
    }
    expect(await problemsFor(Things)).toEqual([
      'Things.get: path parameter(s) without a schema: id',
    ]);
  });

  it('refuses duplicate operation ids and routes without a 2xx', async () => {
    @Controller('dup')
    class Dup {
      @ApiDoc({ operationId: 'same', summary: 'A', responses: { 200: { description: 'Ok.' } } })
      @Get('a')
      a(): void {}

      @ApiDoc({ operationId: 'same', summary: 'B', responses: { 200: { description: 'Ok.' } } })
      @Get('b')
      b(): void {}

      @ApiDoc({
        operationId: 'onlyErrors',
        summary: 'C',
        responses: { 404: { description: 'No.' } },
      })
      @Get('c')
      c(): void {}
    }
    expect(await problemsFor(Dup)).toEqual([
      'Dup.b: operationId "same" already used by Dup.a.',
      'Dup.c: no 2xx response declared',
    ]);
  });

  it('never publishes admin routes: refuses them unless excluded, and omits excluded ones', async () => {
    @Controller('admin/users')
    class AdminUsers {
      @ApiDoc({
        operationId: 'listUsers',
        summary: 'Users',
        responses: { 200: { description: 'Ok.' } },
      })
      @Get()
      list(): void {}
    }
    expect(await problemsFor(AdminUsers)).toEqual([
      'AdminUsers.list: admin route /admin/users must be @ApiExclude()d (ADR-0005).',
    ]);

    @ApiExclude()
    @Controller('admin/users')
    class ExcludedAdmin {
      @Get()
      list(): void {}
    }
    @SkipRateLimit()
    @Controller('public')
    class PublicThing {
      @ApiDoc({
        operationId: 'getPublic',
        summary: 'P',
        responses: { 200: { description: 'Ok.' } },
      })
      @Get()
      get(): void {}

      @ApiExclude()
      @Get('hidden')
      hidden(): void {}
    }
    @Module({ controllers: [ExcludedAdmin, PublicThing] })
    class Root {}
    const doc = await documentFor(Root);
    expect(Object.keys(doc.paths)).toEqual(['/public']);
  });

  it('keeps request schemas self-contained (no component refs on the input side)', async () => {
    const nested = z.strictObject({ item: itemSchema });
    @Controller('nested')
    class Nested {
      @ApiDoc({
        operationId: 'postNested',
        summary: 'N',
        responses: { 204: { description: 'Ok.' } },
      })
      @Post()
      post(@Body(new ZodValidationPipe(nested)) _body: unknown): void {}
    }
    const problems = await problemsFor(Nested);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('request schemas must not nest registered components');
  });
});

describe('toOpenApiPath', () => {
  it('converts params and refuses Express-only syntax', () => {
    expect(toOpenApiPath('/habits/:habitId/entries/:id')).toEqual({
      path: '/habits/{habitId}/entries/{id}',
      params: ['habitId', 'id'],
    });
    expect(toOpenApiPath('/')).toEqual({ path: '/', params: [] });
    expect(toOpenApiPath('/files/*path')).toBeUndefined();
    expect(toOpenApiPath('/a/:id?')).toBeUndefined();
  });
});

describe('validateOpenApiDocument', () => {
  it('reports unresolvable refs, undeclared path params and missing 2xx', async () => {
    @Module({ controllers: [ItemsController] })
    class Root {}
    const doc = await documentFor(Root);
    const broken = structuredClone(doc);
    broken.paths['/items/{id}']!.get!.parameters = [];
    broken.paths['/items']!.get!.responses = {
      default: {
        description: 'x',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Nope' } } },
      },
    };
    const problems = validateOpenApiDocument(broken);
    expect(problems).toEqual(
      expect.arrayContaining([
        'GET /items/{id}: path parameter "id" not declared',
        'GET /items: no 2xx response',
        expect.stringContaining('unresolvable $ref "#/components/schemas/Nope"'),
      ]),
    );
  });
});

describe('apiDocsEnabled', () => {
  it('serves docs outside production by default and in production only when set explicitly', () => {
    expect(apiDocsEnabled({ NODE_ENV: 'development', API_DOCS_ENABLED: undefined })).toBe(true);
    expect(apiDocsEnabled({ NODE_ENV: 'test', API_DOCS_ENABLED: undefined })).toBe(true);
    expect(apiDocsEnabled({ NODE_ENV: 'production', API_DOCS_ENABLED: undefined })).toBe(false);
    expect(apiDocsEnabled({ NODE_ENV: 'production', API_DOCS_ENABLED: true })).toBe(true);
    expect(apiDocsEnabled({ NODE_ENV: 'development', API_DOCS_ENABLED: false })).toBe(false);
  });
});
