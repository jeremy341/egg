// Client-safe forum category list. Keep this file free of server imports: it is
// imported by client components and by the server forum module.
export const FORUM_CATEGORIES = [
  { id: "bug", label: "Bug report" },
  { id: "feature", label: "Feature idea" },
  { id: "question", label: "Question" },
  { id: "discussion", label: "Discussion" },
] as const;

export type ForumCategory = (typeof FORUM_CATEGORIES)[number]["id"];
