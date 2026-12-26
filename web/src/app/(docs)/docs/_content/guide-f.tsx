import type { ReactNode } from "react";
import { B, C, Callout, H2, InternalLink, List, P, Section } from "../_components/prose";
import { docsHref } from "../_data/nav";

/**
 * Container image apps and one-click databases. Both run through Docker Compose on the
 * user's server, so both are offered only where the server check finds the Compose CLI.
 * The database page says plainly what the feature does not do: one copy, no failover,
 * no point-in-time restore, dumps on the same server unless S3 copies are on.
 */
export const GUIDE_F: Record<string, () => ReactNode> = {
  "image-apps": () => (
    <Section
      id="image-apps"
      intro="Run an image from a container registry as an app, without a Git repository."
    >
      <P>
        An image app starts from an image someone already built, such as <C>nginx:1.27</C> or{" "}
        <C>ghcr.io/you/api:2.3.0</C>. Egg pulls it on your server and runs it with the same health check, rollback,
        variables, domains and Stop and Start as an app built from a repository. Your server needs Docker and the
        Docker Compose plugin; the option stays greyed out with the reason until the server check finds both.
      </P>
      <H2 id="image-apps-start" />
      <List ordered>
        <li>
          Open <B>New</B>, <B>Container image</B>, or the <B>Or run a container image</B> button on the New project
          page.
        </li>
        <li>
          Type the image, pick the server and say which port the image listens on, such as 80 for nginx. Egg suggests
          an app name from the image.
        </li>
        <li>
          Press the button to create it. Egg deploys it straight away and opens the deployment log.
        </li>
      </List>
      <P>
        The advanced options set a background worker instead of a web app, the port on the server, the health check
        path and when Egg pulls the image. By default Egg pulls only when the server does not have the image yet. You
        can also pull on every deploy, or never pull and use the copy already on the server.
      </P>
      <Callout tone="tip" title="Use a version tag">
        A tag such as <C>latest</C> can point at a different image tomorrow. A version tag, or a digest with{" "}
        <C>@sha256:</C>, keeps each deploy and each rollback on the image you tested.
      </Callout>
      <H2 id="image-apps-private" />
      <P>
        For a private image, open the advanced options and pick a saved registry login for that host, or add one with
        a username and a read-only token. Egg seals the token with <C>APP_SECRET</C> and never shows it again. On a
        deploy it goes into the same temporary Docker config Compose projects pull with, which Egg removes after the
        pull. A saved login belongs to your account, so your other image apps can pick it too.
      </P>
      <H2 id="image-apps-updates" />
      <P>
        To change the image, open the app&apos;s Settings, <B>Build</B>, and edit the image card, then deploy. Each
        deploy is a release, so rollback returns to the image the previous release ran. Stop keeps the app stopped
        until you press Start, also after the server restarts. An image app has no Git pushes, so it has no deploy on
        push and no pull request previews.
      </P>
      <P>
        To give an image app a database, see <InternalLink href={docsHref("databases")}>Databases</InternalLink>.
      </P>
    </Section>
  ),

  databases: () => (
    <Section
      id="databases"
      intro="A Postgres or Redis database on your own server, with a generated password, daily dumps and a restore button."
    >
      <P>
        Egg runs the database as a small Docker Compose stack on the server you choose, with its data in a named
        Docker volume. It needs Docker and the Docker Compose plugin on that server; Egg checks before it offers the
        option. Postgres 17 or 16 and Redis 7.4 are available.
      </P>
      <H2 id="databases-create" />
      <List ordered>
        <li>
          Open <B>Databases</B> in the sidebar, or <B>Add a database</B> on an app&apos;s Settings.
        </li>
        <li>Pick Postgres or Redis, the server, and the app that should use it.</li>
        <li>Press the button to create it. The first start pulls the image, which can take a minute.</li>
      </List>
      <P>
        Egg makes a random password and keeps it sealed with <C>APP_SECRET</C>, like your other secrets. On the
        server, it sits in a file only your user can read. The database listens on <C>127.0.0.1</C> only, so it is
        never reachable from the internet. The advanced options set the name, version, variable name, port, the dump
        hour and how many dumps to keep.
      </P>
      <H2 id="databases-connect" />
      <P>
        The app you pick gets the address in a variable at its next deploy: <C>DATABASE_URL</C> for Postgres and{" "}
        <C>REDIS_URL</C> for Redis, unless you choose another name. You never copy the password. When the app runs
        in a container, the container Egg watches joins the database&apos;s private Docker network and reaches it by
        name; a native app reaches it on its <C>127.0.0.1</C> port. Changing or removing the link takes effect when you deploy the app again. Branch
        previews do not get the variable, so a preview never writes to your production data.
      </P>
      <P>
        The database page also has a shell command and the port, for when you want to look inside it yourself over
        SSH.
      </P>
      <H2 id="databases-dumps" />
      <P>
        Every day at 03:00 UTC, unless you change the hour or turn it off, a timer on your server dumps the database
        into its folder and keeps the newest 7 dumps. A dump that cannot be read back counts as failed, and the page
        says so. <B>Back up now</B> makes one at any time.
      </P>
      <P>
        <B>Restore</B> asks you to type the database name. Before it changes anything, Egg makes one more dump of the
        current data, so a restore can itself be undone. A Postgres restore replaces the tables that are in the dump,
        and keeps tables created after it. A Redis restore replaces the whole dataset and restarts Redis. The database
        must be running to restore.
      </P>
      <H2 id="databases-limits" />
      <List>
        <li>
          <B>One copy.</B> There are no replicas and no automatic failover. If the server is down, so is the database.
        </li>
        <li>
          <B>No point-in-time restore.</B> You can go back to a dump, not to a moment between dumps. Redis saves to
          disk about once a minute, so the last minute of writes can be lost in a crash.
        </li>
        <li>
          <B>Dumps stay on the same server unless you turn on copies.</B> If you lose the server, you lose the dumps
          with it. Turn on <B>Copy dumps off this server</B> on the database’s page, described on{" "}
          <InternalLink href={docsHref("backups")}>Backups and restore</InternalLink>.
        </li>
      </List>
      <H2 id="databases-delete" />
      <P>
        Stop asks first, and a stopped database stays stopped until you press Start. Deleting needs the database name
        typed in. It keeps the data volume and the dumps on the server unless you also tick the box to delete them.
        While the old volume is there, Egg refuses to create a new database with the same name on that server, so
        nothing overwrites it. Deleting an app never deletes its database.
      </P>
    </Section>
  ),
};
