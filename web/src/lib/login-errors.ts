/** What the sign-in page says for each `?error=` code. */
export const LOGIN_ERRORS: Record<string, string> = {
  not_configured: "Sign-in is not set up on this installation yet.",
  denied: "You did not approve the sign-in. Try again when you are ready.",
  invalid_request: "That sign-in link was not valid. Please try again.",
  state_mismatch: "The sign-in took too long or came from another browser. Please try again.",
  login_failed: "Sign-in did not work. Please try again in a moment.",
  provider_unreachable: "The sign-in provider could not be reached. Try again in a moment, or ask whoever runs this instance.",
  not_allowed: "This account is not allowed to sign in to this instance.",
  email_unverified: "The provider has not verified your email address, so it cannot be used to sign in.",
  registration_off: "Making an account with a password is not turned on for this instance.",
  invalid_details: "Enter a name and a valid email address.",
  password_mismatch: "The two passwords do not match.",
  password_weak: "Use a password at least 12 characters long and no more than 256 bytes.",
  signups_closed: "New accounts are closed on this instance. Ask whoever runs it for access.",
  signup_invite_invalid: "That invitation link is invalid, expired, or already used. Ask whoever runs this instance for a new one.",
  email_taken: "An account already uses that email address. Sign in instead.",
  rate_limited: "Too many sign-in attempts. Wait a minute and try again.",
  password_invalid: "That password or recovery key is not right.",
  local_password: "The local password is incorrect.",
  local_recovery: "The recovery key is incorrect. Check the private .env.local file.",
  local_password_invalid: "Use a password at least 12 characters long and no more than 256 bytes.",
  local_password_mismatch: "The new passwords do not match.",
  local_password_conflict: "The local password changed in another request. Try again or sign in.",
  email_code_invalid: "That code is not right, or it has expired or run out. Ask for a new code.",
  email_code_unavailable: "Sign-in by email code is not set up on this installation yet.",
  login_link_invalid: "That sign-in link is invalid, expired, already used, or cannot sign in this account. Ask whoever runs this instance for a new one.",
  email_in_use: "This email address already signs in another way on this instance. Use that sign-in instead.",
  bot_check_failed: "The bot check did not pass. Reload the page and try again.",
};

export function loginErrorMessage(code: string): string {
  return Object.hasOwn(LOGIN_ERRORS, code) ? LOGIN_ERRORS[code] : "Something went wrong signing in.";
}
