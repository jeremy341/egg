/**
 * What the "What's new" dialog lists, newest first.
 *
 * To add an entry: put it at the top with a new `id`, which is what brings the unread dot back.
 * Only list changes a signed-in person can notice, with the date of the commit that made them.
 */
export type WhatsNewEntry = {
  /** Unique and never reused: the browser remembers the newest id it has shown. */
  id: string;
  /** YYYY-MM-DD */
  date: string;
  title: string;
  body: string;
};

export const WHATS_NEW: readonly [WhatsNewEntry, ...WhatsNewEntry[]] = [
  {
    id: "move-projects",
    date: "2026-12-24",
    title: "Move a project, or change its Git connection",
    body: "Project settings can now move a project to another organization or make it personal, after showing whose access changes. The project owner can also replace the Git connection it deploys with.",
  },
  {
    id: "deployment-controls",
    date: "2026-12-23",
    title: "Start, stop and restart a live release",
    body: "The page for your current production deployment can now start, stop and restart it, and set memory and CPU limits. These controls are for the project owner.",
  },
  {
    id: "missed-pushes",
    date: "2026-12-23",
    title: "Catch a missed GitHub push",
    body: "For a project with a linked repository, the Deployments page now compares the production branch with the last deploy. The project owner can deploy a missed commit from there.",
  },
  {
    id: "container-contents",
    date: "2026-12-16",
    title: "See what is on your container",
    body: "Each connected server has a Container contents page. Open it from the server menu.",
  },
  {
    id: "account-export",
    date: "2026-12-16",
    title: "Download your account data",
    body: "The Account page can save a JSON copy of your Egg records. Secret values, keys and hashes are left out.",
  },
  {
    id: "session-details",
    date: "2026-12-16",
    title: "More detail on where you are signed in",
    body: "The Account page shows when each signed-in browser was last used and when its session expires.",
  },
  {
    id: "email-code",
    date: "2026-12-15",
    title: "Sign in with an emailed code",
    body: "If this Egg has email set up, the sign-in page can send you a code to sign in with.",
  },
];
