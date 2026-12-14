import type { FormState } from './form-state';

export function FormError({ state }: { state: FormState | null }) {
  return (
    <div role="alert">
      {state && (
        <div className="alert">
          <p>{state.message}</p>
          {state.issues.length > 0 && (
            <ul>
              {state.issues.map((issue) => (
                <li key={`${issue.path}: ${issue.message}`}>
                  {issue.path ? `${issue.path}: ` : ''}
                  {issue.message}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
