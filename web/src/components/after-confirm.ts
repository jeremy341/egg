/**
 * For a confirmed action that removes the button which opened the dialog. The page changes just after
 * the dialog has closed, and focus then goes to the control that took the button's place.
 */
export function afterConfirm(apply: () => void, focusId: string) {
  window.setTimeout(() => {
    apply();
    window.setTimeout(() => document.getElementById(focusId)?.focus());
  }, 180);
}
