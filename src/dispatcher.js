import { z } from 'zod';

export const dispatcherSchema = z.strictObject({
  agent: z.enum(['codex', 'agy']),
  sessionId: z.string().trim().min(1).max(128).regex(/^[a-zA-Z0-9._-]+$/),
  label: z.string().trim().min(1).max(80).regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u).optional(),
});
