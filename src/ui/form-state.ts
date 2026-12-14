import { AppError, type FieldIssue } from '@/domain/errors';

export interface FormState {
  message: string;
  issues: readonly FieldIssue[];
}

/**
 * A form's server action. If it takes more arguments, bind them in the server component. Binding in
 * the client component makes React wait forever when the form is sent before the page has hydrated.
 */
export type FormAction<State = FormState | null> = (
  state: State | null,
  form: FormData,
) => Promise<State>;

/** Turns expected failures into form feedback. Anything else goes to the error page. */
export function toFormState(error: unknown): FormState {
  if (error instanceof AppError) return { message: error.message, issues: error.issues };
  throw error;
}
