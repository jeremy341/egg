// Our additions to cn's default class groups. Without them the merger reads `text-title-1` as a
// text colour, so `cn("text-title-1", "text-muted-foreground")` would silently drop the size.
// Keep this list in step with the `text-*` size utilities in globals.css, then rebuild the tables
// the app imports (cn-tables.ts; utils.test.ts fails while they are out of date):
//
//   pnpm exec cn build --full --no-css --config src/lib/cn.config.mjs -o src/lib/cn-tables.ts
const config = {
  extend: {
    classGroups: {
      "font-size": [
        {
          text: [
            "title-1",
            "title-2",
            "title-3",
            "body",
            "body-lg",
            "label",
            "caption",
            "stat",
            "docs-h1",
            "docs-lead",
            "docs-h2",
            "docs-h3",
            "docs-small",
            "prose",
            "code",
          ],
        },
      ],
    },
  },
};

export default config;
