import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/lib/api/errors';
import { StepUpCancelled, runWithStepUp } from './step-up-provider';

vi.mock('@/lib/api/admin-api', () => ({ adminApi: {} }));

const stepUpRequired = () => new ApiError('ADMIN_STEP_UP_REQUIRED', 'x', 403);

describe('runWithStepUp', () => {
  it('runs the action once when no step-up is needed', async () => {
    const action = vi.fn().mockResolvedValue('ok');
    const prompt = vi.fn();
    await expect(runWithStepUp(action, prompt)).resolves.toBe('ok');
    expect(prompt).not.toHaveBeenCalled();
  });

  it('asks for a step-up on ADMIN_STEP_UP_REQUIRED and runs the action again', async () => {
    const action = vi.fn().mockRejectedValueOnce(stepUpRequired()).mockResolvedValueOnce('ok');
    const prompt = vi.fn().mockResolvedValue(true);
    await expect(runWithStepUp(action, prompt)).resolves.toBe('ok');
    expect(prompt).toHaveBeenCalledOnce();
    expect(action).toHaveBeenCalledTimes(2);
  });

  it('stops when the admin cancels the prompt', async () => {
    const action = vi.fn().mockRejectedValue(stepUpRequired());
    await expect(runWithStepUp(action, async () => false)).rejects.toBeInstanceOf(StepUpCancelled);
    expect(action).toHaveBeenCalledOnce();
  });

  it('retries at most once and passes other errors through', async () => {
    const action = vi.fn().mockRejectedValue(stepUpRequired());
    await expect(runWithStepUp(action, async () => true)).rejects.toMatchObject({
      code: 'ADMIN_STEP_UP_REQUIRED',
    });
    expect(action).toHaveBeenCalledTimes(2);
    const denied = vi.fn().mockRejectedValue(new ApiError('ADMIN_PERMISSION_DENIED', 'x', 403));
    const prompt = vi.fn();
    await expect(runWithStepUp(denied, prompt)).rejects.toMatchObject({
      code: 'ADMIN_PERMISSION_DENIED',
    });
    expect(prompt).not.toHaveBeenCalled();
  });
});
