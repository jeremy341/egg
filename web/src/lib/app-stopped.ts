/**
 * What a stopped app answers to anything that would run it: a deploy, a redeploy, a rollback, a restart, a deploy
 * hook, an archive upload. Only Start runs it. Shared by the server's refusals and the buttons that are switched off.
 */
export const APP_STOPPED_MESSAGE = "This app is stopped. Press Start in its settings to run it again; deploys, rollbacks and restarts do not start it.";
export const APP_STOPPED_CODE = "app_stopped";
/** The short form for a disabled button's hint. */
export const APP_STOPPED_HINT = "This app is stopped. Press Start in its settings first.";
