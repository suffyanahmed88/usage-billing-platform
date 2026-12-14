import { AppError, type FieldIssue } from '@/domain/errors';

export interface FormState {
  message: string;
  issues: readonly FieldIssue[];
}

/** Turns expected failures into form feedback. Anything else goes to the error page. */
export function toFormState(error: unknown): FormState {
  if (error instanceof AppError) return { message: error.message, issues: error.issues };
  throw error;
}
