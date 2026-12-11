import type { WizardFormState } from '@/lib/partner/form';

/**
 * A change of the form: the fields to set, or — when they depend on what the
 * form holds — a function of the form as it is when the change is applied. A
 * handler that waits (an upload) has only the form it began with: lists built
 * from that one bring back what the partner removed meanwhile (V5).
 */
export type FormChange =
  | Partial<WizardFormState>
  | ((now: WizardFormState) => Partial<WizardFormState>);

/** Common props every wizard section receives from the orchestrator. */
export type SectionProps = {
  form: WizardFormState;
  patch: (change: FormChange) => void;
  /** Read-only mode (self-suspended establishment in edit — Commit 4b). */
  disabled?: boolean;
};
