import type { ReactNode } from "react";
import { repoLink } from "@/lib/developer";
import { CodeBlock } from "../_components/code-block";
import { B, C, Callout, ExternalLink, H2, InternalLink, List, P, Section, Table } from "../_components/prose";
import { docsHref } from "../_data/nav";

/**
 * Teams, sign-in security, build steps, connecting apps, backups and running a beta.
 * Every button and field name here is the one on screen. Where something has no screen,
 * the page says so and gives the API call or command. Where something has not been run
 * on a real server, the page says that too.
 */

const link = (id: string, title: string) => <InternalLink href={docsHref(id)}>{title}</InternalLink>;

export const GUIDE_G: Record<string, () => ReactNode> = {
  teams: () => (
    <Section id="teams" intro="An organization lets the people who run it manage a set of projects together.">
      <H2 id="teams-create" />
      <P>
        Open <B>Organizations</B> in the sidebar, type a <B>Name</B> under <B>New organization</B> and press{" "}
        <B>Create organization</B>. You become its owner. Owners and admins can rename it with{" "}
        <B>Organization name</B> and <B>Save name</B>. There is no button or API call to delete an organization.
      </P>

      <H2 id="teams-roles" />
      <Table
        caption="Organization roles"
        head={["Role", "What it can do"]}
        rows={[
          ["Owner", "Everything an admin can do, plus change roles, invite owners and remove anyone."],
          ["Admin", "Manage every project in the organization, invite admins, members and guests, remove members and guests, and set budgets."],
          ["Member", "See the member list and their own budget. No access to other people’s projects."],
          ["Guest", "The same access as a member today."],
        ]}
      />
      <Callout tone="warning" title="Owners and admins get full access to every project here">
        Full access includes changing settings and environment variables, and reading variables that are not marked
        secret. There are no per-project roles. A project has one owner, and the organization’s owners and admins can
        manage it too.
      </Callout>
      <P>
        Only an owner changes roles, with the role list beside a person’s name. An owner cannot change their own role
        there and has no <B>Leave organization</B> button. To leave, make another person an owner and ask them to
        change your role first.
      </P>

      <H2 id="teams-invite" />
      <List ordered>
        <li>
          On the organization page, type the address under <B>Invite by email</B>, pick a <B>Role</B> and press{" "}
          <B>Send invitation</B>.
        </li>
        <li>
          Egg sends the link through the mail webhook (<C>EMAIL_WEBHOOK_URL</C>) if one is set, and otherwise through
          the saved SMTP server. If neither delivers it, the page shows a <B>one-time invitation link</B>. Copy it then
          and send it yourself: it is not shown again.
        </li>
        <li>
          The person signs in with that email address, opens the link and presses <B>Accept invitation</B>.
        </li>
      </List>
      <List>
        <li>An invitation lasts 7 days. <B>Resend</B> makes a new link and the old one stops working. <B>Cancel</B> ends it.</li>
        <li>Inviting the same address again replaces the earlier invitation.</li>
        <li>It stops working if the person who sent it loses the right to invite, or is suspended.</li>
        <li>Accepting never lowers the role of somebody who is already a member.</li>
      </List>
      <Callout tone="warning" title="The account’s email address must be verified">
        A password account made with <B>Create an account</B> starts with an unverified address. Open <B>Account</B>,
        press <B>Send code</B> under <B>Email address</B> and type in the 8-digit code from the email. The invitation
        page offers the same step when it refuses you. Opening the invitation link is not enough, because a link can be
        copied by hand. If this Egg has no mail set up, whoever runs it can check that the address is yours and run{" "}
        <C>pnpm run admin -- verify-email you@example.com</C> in <C>web/</C> on the server. Once a password account’s
        address is verified, sign in with the password: an email code for that address is refused.
      </Callout>

      <H2 id="teams-projects" />
      <P>
        A new project belongs to you alone. To put it in an organization, open the project’s <B>Settings</B>, find{" "}
        <B>Move Project</B>, pick a place under <B>Move to</B> and press <B>Review move</B>. The review lists who gains
        access and who loses it. Press <B>Move project</B> to confirm. If something changed in the meantime, press{" "}
        <B>Review again</B>.
      </P>
      <List>
        <li>
          The project’s owner, or an owner or admin of its current organization, can move it. They must also be an owner
          or admin of the organization it goes to, and the project’s owner must be a member there.
        </li>
        <li>
          <B>Personal (no organization)</B> takes it out again. Owners and admins can also do this from the{" "}
          <B>Projects</B> list on the organization page, with <B>Move</B>.
        </li>
        <li>The project keeps its owner, its server and its running app. Moving changes only who can manage it.</li>
        <li>
          Somebody who owns projects in the organization cannot leave or be removed until those projects are moved.
        </li>
        <li>
          Removing a person does not take back what they already saw. Rotate the deploy hook and any secrets they could
          reach.
        </li>
      </List>

      <H2 id="teams-budgets" />
      <P>
        A budget caps the CPU and memory that one person’s projects in this organization may reserve in total. Owners
        and admins pick a person under <B>Member budgets</B>, fill <B>CPU budget (cores)</B> (0.01 to 1024) and{" "}
        <B>Memory budget (MB)</B> (128 to 1,048,576) and press <B>Save budget</B>. An empty field means no budget.
        Everyone else sees their own figures under <B>Your budget</B>.
      </P>
      <List>
        <li>
          While a budget is set, each of that person’s projects here needs its own limit. A production deploy of a
          project with no limit, or one that would go over the budget, is refused.
        </li>
        <li>A limit cannot be cleared while a budget covers it, and a move that would not fit is refused.</li>
        <li>Previews are not counted against a budget.</li>
      </List>
      <Callout tone="warning" title="Project limits have no field in the dashboard">
        The budget card tells you to set limits in each project’s settings, but the settings page has no field for
        them. Set them through the API with a token that has <C>projects:write</C>:
      </Callout>
      <CodeBlock
        label="Set one project's limits"
        code={`curl -X PUT "$EGG_URL/api/v1/projects/$PROJECT_ID/resource-limits" \\
  -H "Authorization: Bearer $EGG_TOKEN" \\
  -H "Content-Type: application/json" \\
  -d '{"cpuCores":0.5,"memoryLimitMb":512}'`}
      />
      <P>
        Scripts can set budgets too, with the <C>orgs:manage</C> permission. See {link("api", "Access tokens and the API")}.
      </P>
    </Section>
  ),

  signin: () => (
    <Section id="signin" intro="The ways into an account, what protects it, and what you can turn off or take back.">
      <H2 id="signin-methods" />
      <P>Which methods the login page shows depends on how whoever runs your Egg set it up.</P>
      <Table
        caption="Sign-in methods"
        head={["Button or link on the login page", "When it is offered"]}
        rows={[
          [<B key="h">Continue with Hack Club</B>, "Hack Club is set up."],
          [<B key="o">Continue with (your provider)</B>, "An OpenID Connect provider is set up."],
          [<B key="e">Email me a sign-in code</B>, "Email codes are turned on and mail is set up. The six-digit code works once and lasts 10 minutes."],
          [<B key="p">Sign in with a password</B>, "Always linked. It works for password accounts and for accounts that turned a password on."],
          [<B key="c">Create an account</B>, "Password accounts are turned on."],
          [<B key="k">Sign in with a passkey</B>, "Egg is on HTTPS with a domain name, or at localhost."],
          [<B key="l">Sign in on this computer</B>, "Local mode, the one-person setup."],
        ]}
      />
      <P>
        A password account gets a recovery key once, when it is made. It is the only way back in if you forget the
        password: use <B>Forgot your password?</B> under the password form.
      </P>

      <H2 id="signin-passkeys" />
      <P>
        A passkey signs you in with a fingerprint, face, device PIN or security key. It is an extra way into an account
        you already have. On <B>Account</B>, under <B>Passkeys</B>, press <B>Add a passkey</B>, type a name and press{" "}
        <B>Create passkey</B>. Each one can be renamed with <B>Rename</B> or taken away with <B>Remove</B>.
      </P>
      <List>
        <li>Adding or removing a passkey needs a sign-in from the last 5 minutes. Renaming does not.</li>
        <li>An account can hold 20. The last one cannot be removed if it is the only way in.</li>
        <li>A passkey is tied to the host name of your Egg. If that name changes, add it again.</li>
        <li>Resetting a password with the recovery key removes every passkey. Changing it, or signing out other browsers, does not.</li>
      </List>

      <H2 id="signin-confirm" />
      <P>
        Some steps ask you to sign in again if your last sign-in is more than 5 minutes old: turning on Terminal or File
        changes, turning on password sign-in, adding or removing a passkey, downloading your data and deleting your
        account. The <B>Confirm it is you</B> page offers what your account can use: <B>Confirm with a passkey</B>,
        your provider, an email code or your password.
      </P>

      <H2 id="signin-sessions" />
      <P>
        A sign-in lasts 30 days unless the person running Egg chose otherwise. <B>Where you are signed in</B> on{" "}
        <B>Account</B> lists each browser. Press <B>Sign out</B> beside one you do not recognise, or{" "}
        <B>Sign out everywhere else</B>. Ending a session closes your open terminals.
      </P>

      <H2 id="signin-tokens" />
      <P>
        Scripts and agents do not sign in. They use an access token from the <B>Developer</B> page, which can do only
        what its permissions name. A token cannot manage your account, your sessions or other tokens, and it lasts 7,
        30, 90 or 365 days. Tokens holding <C>terminal:use</C>, <C>files:write</C> or <C>jobs:write</C> last 7 days at
        most. <C>orgs:manage</C> lets a token set member budgets in organizations where you are an owner or admin. The
        full list of permissions is on {link("api", "Access tokens and the API")}. Revoke any token you no longer use;
        resetting a password also ends your tokens and app grants.
      </P>

      <H2 id="signin-emails" />
      <P>
        Under <B>Event emails</B> on <B>Account</B>, tick <B>Alerts</B> (a project is down, a resource is high or a
        scheduled job failed) or <B>Deployments</B> (a deploy finished or regressed). Both are off until you tick them,
        and a change saves at once.
      </P>
      <List>
        <li>They cover only the projects you own, not others you manage through an organization.</li>
        <li>They go to your verified address. A password account gets none until you verify the address on <B>Account</B>.</li>
        <li>Nothing is sent if this Egg has no mail set up.</li>
        <li>Sign-in codes and invitations are always sent, whatever you tick.</li>
      </List>
    </Section>
  ),

  "release-and-secrets": () => (
    <Section id="release-and-secrets" intro="Run a command before a new release goes live, and give a Dockerfile build values the running app never sees.">
      <H2 id="release-command" />
      <P>
        A release command runs once on each production deploy, after the build and before the new release goes live. A
        common use is a database migration, such as <C>npm run db:migrate</C>. Set it in the project’s{" "}
        <B>Settings</B>: open <B>Build and run settings</B>, then <B>How it builds</B>, fill <B>Release command</B> and
        press <B>Save</B>. It applies from the next deploy. The CLI does the same with{" "}
        <C>egg deploy build-config set --release-cmd</C>.
      </P>
      <List>
        <li>It is one shell line of up to 500 characters, with the app’s environment variables.</li>
        <li>A native app runs it in the new release folder. A Docker app runs it in a one-off container from the new image.</li>
        <li>
          If it exits with an error or takes longer than 10 minutes, the deploy fails and the current release keeps
          running. The output is in the deployment log.
        </li>
        <li>Pull request previews and rollbacks never run it.</li>
      </List>
      <Callout tone="warning" title="A failed deploy does not undo what the command did">
        If a migration changed the database before the deploy failed, the old release now runs against the new tables.
        Write migrations that the old code can live with.
      </Callout>
      <P>The release command has not yet been run on a real container. Try it on a project you can afford to break first.</P>

      <H2 id="release-secrets" />
      <P>
        Build secrets are private values a Dockerfile needs while it builds, such as a package registry token. The
        running app does not get them, and they are not build arguments or image layers. The <B>Build Secrets</B> card
        appears in the settings of a project built from a <B>Dockerfile</B>. Fill <B>Name</B> and <B>Value</B> and press{" "}
        <B>Save</B>, then deploy again.
      </P>
      <CodeBlock label="Read a secret in your Dockerfile" code={"RUN --mount=type=secret,id=NPM_TOKEN cat /run/secrets/NPM_TOKEN"} />
      <List>
        <li>Values are stored encrypted and never shown again. Save the same name to replace one.</li>
        <li>A project holds up to 20 secrets of up to 10,000 characters each.</li>
        <li>Only production builds get them. Pull request previews never do.</li>
        <li>
          If you stop building from a Dockerfile, the card stays while secrets are stored, so you can delete them.
          They are not used in the meantime.
        </li>
        <li>A command in your Dockerfile can still print or copy a secret. Egg cannot stop that.</li>
      </List>
    </Section>
  ),

  "connect-apps": () => (
    <Section id="connect-apps" intro="Give one app the address of another app, or of a one-click database, without copying ports and passwords.">
      <H2 id="connect-apps-apps" />
      <P>
        Put <C>{"${project:<id>}"}</C> in an environment variable and a production deploy replaces it with the other
        app’s internal address, such as <C>127.0.0.1:3000</C>. Add <C>http://</C> yourself when you need a URL. You do
        not have to type the id: in the project’s <B>Settings</B>, under the variable form, open{" "}
        <B>Connect to another app</B>, choose it under <B>App</B> and press <B>Add to value</B>. Then save and deploy.
      </P>
      <CodeBlock label="A variable's value" code={"http://${project:0f8c1e2a-1b2c-4d3e-9f10-aabbccddeeff}/internal"} />
      <Table
        caption="What a reference needs"
        head={["Rule", "Otherwise"]}
        rows={[
          ["The app using it runs directly on the server, not in a container.", "The deploy fails."],
          ["Both apps are on the same server.", "The deploy fails."],
          ["The owner of the app using it can open the other app.", "The deploy fails."],
          ["The other app is running and has a production release.", "The deploy fails. Deploy or start it first."],
        ]}
      />
      <P>
        Previews get an empty value. The address is fixed when you deploy, so if the other app’s port changes, deploy
        this one again. Only the address is shared, never the other app’s variables.
      </P>

      <H2 id="connect-apps-databases" />
      <P>
        A one-click database needs no reference. On <B>Databases</B>, pick the app under <B>Connect to app</B> when you
        add one, or later on the database’s page choose it under <B>App</B> in the <B>Connection</B> card and press{" "}
        <B>Save</B>. The next production deploy puts the address and password in <C>DATABASE_URL</C> (Postgres) or{" "}
        <C>REDIS_URL</C> (Redis), or the <B>Variable name</B> you chose.
      </P>
      <List>
        <li>A native app and a container app can both use it. Egg picks the right address for each.</li>
        <li>The app and the database must be on the same server.</li>
        <li>Previews do not get the variable.</li>
      </List>
      <P>
        See {link("databases", "Databases")} to create one. Databases and container networking have not yet been run on a
        real container.
      </P>
    </Section>
  ),

  backups: () => (
    <Section id="backups" intro="What gets copied, where the copy lives, and how to get it back.">
      <H2 id="backups-what" />
      <Table
        caption="Three different backups"
        head={["What", "Where the copy is", "How you restore it"]}
        rows={[
          ["A one-click database", "On your server, and in S3 if you turn that on", "Restore, on the database’s page"],
          ["A Postgres database you brought yourself", "In the S3 storage of your Egg", "By hand, with pg_restore"],
          ["Egg’s own database: accounts, projects and settings", "On the machine that runs Egg, and in S3 if set up", "deploy/restore.sh, with Egg stopped"],
        ]}
      />
      <P>None of these includes the files your app writes to disk. Copy those yourself.</P>

      <H2 id="backups-dumps" />
      <P>
        A one-click database is dumped every day at 03:00 UTC and keeps the newest 7 dumps. Change both under{" "}
        <B>Schedule</B> in the <B>Dumps</B> card, then press <B>Save schedule</B>. <B>Back up now</B> makes a dump at any
        time. To go back, press <B>Restore</B> beside a dump and type the database name. Egg dumps the current data
        first, so a restore can itself be undone. Details are on {link("databases", "Databases")}.
      </P>

      <H2 id="backups-offsite" />
      <P>
        Dumps on the server are lost if the server is lost. Turn on <B>Copy dumps off this server</B> in the{" "}
        <B>Off-server copies</B> card to keep copies in S3 storage. The person running Egg sets that storage up with the{" "}
        <C>BACKUP_S3_*</C> settings; without it the card says <B>S3 storage is not set up</B>.
      </P>
      <List>
        <li>
          <B>Back up now</B> copies its dump at once. Egg picks up scheduled dumps about once an hour. <B>Copy now</B>{" "}
          copies any dump that is not in S3 yet.
        </li>
        <li>The copy passes through Egg, so your server never holds the storage keys. One dump can be up to 5 GiB.</li>
        <li>
          Egg does not prune the copies to match the dumps on the server. Set a lifecycle rule on the bucket to remove
          old ones.
        </li>
        <li>
          Turning copies off keeps the ones already there. Deleting a database keeps them too, unless you also tick the
          box that deletes its data, which deletes its copies.
        </li>
        <li>
          <B>Restore</B> beside a copy downloads it, puts it back on the server and restores it into the same database.
        </li>
      </List>
      <Callout tone="warning" title="If the whole server is lost">
        Egg has no button that restores a copy into a new database on another server. The copies are in your bucket
        under <C>databases/</C>: download one with your storage provider’s tools and load it with <C>pg_restore</C>, or
        for Redis start a server from the <C>.rdb</C> file.
      </Callout>
      <P>Off-server copies have not yet been run against a real bucket or a real container. Practise a restore before you rely on one.</P>

      <H2 id="backups-own-database" />
      <P>
        For a Postgres database that is not a one-click one, set the project’s production <C>DATABASE_URL</C> or{" "}
        <C>POSTGRES_URL</C>, then in <B>Settings</B> open <B>Backups and config file</B> and press <B>Back up now</B> in
        the <B>Database backups</B> card. When scheduled backups are on for your Egg, a copy is also made with each of
        Egg’s own backups.
      </P>
      <P>
        The copy is a <C>pg_dump</C> custom-format file under <C>projects/</C> in the bucket. It needs{" "}
        <C>pg_dump</C> on the machine that runs Egg. Egg does not list earlier copies and has no restore button for
        them: download the file with your provider’s tools and run <C>pg_restore</C>.
      </P>

      <H2 id="backups-egg" />
      <P>
        An administrator opens <B>Administration</B>, then <B>Backups</B>, and presses <B>Back up now</B>.{" "}
        <B>Check backup</B> opens a temporary copy and tests that it can be restored. Set <C>BACKUP_SCHEDULE_HOURS</C> for
        automatic backups. Keep <C>APP_SECRET</C> somewhere else too: it is not in the backup, and without it a restored
        Egg cannot open your SSH keys, variables or database passwords. See {link("selfhost", "Running your own")} for the
        restore command.
      </P>
    </Section>
  ),

  "run-beta": () => (
    <Section id="run-beta" intro="What to set before you let other people onto your own Egg.">
      <Callout tone="warning" title="Egg is not proven on a real server yet">
        Deploys, databases, the terminal and release commands are tested against a stand-in server, not a real Nest
        container. Read <ExternalLink href={repoLink("docs/release-readiness.md")}>release readiness</ExternalLink> and
        tell your testers it is a beta.
      </Callout>

      <H2 id="run-beta-checklist" />
      <List ordered>
        <li>Run it on HTTPS with a domain name, as in {link("selfhost", "Running your own")}.</li>
        <li>
          Claim the instance: open <C>/setup</C> and give the setup token, which is <C>SETUP_TOKEN</C> or the one in the
          server log. That account is the first administrator.
        </li>
        <li>
          Choose how people sign in: <C>HACKCLUB_CLIENT_ID</C> and <C>HACKCLUB_CLIENT_SECRET</C>, the three{" "}
          <C>AUTH_OIDC_*</C> values, <C>PASSWORD_ACCOUNTS=1</C> or <C>EMAIL_CODE_SIGNIN=1</C>. Every setting is in{" "}
          <ExternalLink href={repoLink("docs/selfhost/README.md")}>the self-hosting guide</ExternalLink>.
        </li>
        <li>Choose who may make an account.</li>
        <li>Set up mail.</li>
        <li>Turn on backups and keep <C>APP_SECRET</C> somewhere safe.</li>
      </List>

      <H2 id="run-beta-mail" />
      <P>
        Email codes, invitations and event emails need mail. Set <C>EMAIL_WEBHOOK_URL</C> to send them through your own
        mail service, or save an SMTP server. SMTP has no screen: an administrator saves it through the API with a token
        that has <C>projects:write</C>.
      </P>
      <CodeBlock
        label="Save the SMTP server"
        code={`curl -X PUT "$EGG_URL/api/v1/smtp" \\
  -H "Authorization: Bearer $EGG_TOKEN" \\
  -H "Content-Type: application/json" \\
  -d '{"host":"smtp.example.com","port":465,"secure":true,"username":"egg@example.com","password":"...","fromAddress":"egg@example.com"}'`}
      />
      <P>
        With a username, the connection must use TLS: <C>secure</C> for port 465, or STARTTLS. Leave <C>password</C> out
        to keep the saved one; a new host needs it again. There is no test button, so send yourself an invitation to
        check delivery.
      </P>

      <H2 id="run-beta-signup" />
      <Table
        caption="Who can make an account"
        head={["SIGNUP_MODE", "New accounts"]}
        rows={[
          [<C key="o">open</C>, "Anyone who can use one of your sign-in methods. This is the default."],
          [<C key="i">invite_only</C>, "Only with a signup invitation for that email address."],
          [<C key="c">closed</C>, "None. People who already have an account still sign in."],
        ]}
      />
      <P>
        An administrator can also close signups without a restart by setting the <C>signups_enabled</C> flag to{" "}
        <C>false</C> with <C>PUT /api/v1/instance-flags</C>. There is no switch for it on screen. A signup invitation has
        no screen either. Sign in as an administrator and run this in the browser’s developer console on your Egg:
      </P>
      <CodeBlock
        label="Invite one person to sign up"
        code={`await (await fetch("/api/admin/signup-invites", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ email: "friend@example.com", days: 7 })
})).json()`}
      />
      <P>
        Send the <C>url</C> from the answer to that person. Egg does not email it. They open it and, within 15 minutes,
        make their account with the same email address. It works once. The same address, <C>GET</C>, lists invitations,
        and <C>DELETE /api/admin/signup-invites/{"{id}"}</C> removes an unused one.
      </P>
      <Callout tone="note" title="A signup invitation is not an organization invitation">
        In <C>invite_only</C> mode a new teammate needs both: the signup invitation to make an account, then the{" "}
        {link("teams", "organization")} invitation. A password account has to verify its address before it can accept
        the organization invitation.
      </Callout>

      <H2 id="run-beta-turnstile" />
      <P>
        Set <C>TURNSTILE_SITE_KEY</C> and <C>TURNSTILE_SECRET_KEY</C> together to add Cloudflare Turnstile to password
        sign-up and to requests for an email code. It does not cover Hack Club or provider sign-in, or typing a
        password. The forms then need JavaScript, and a check that fails or cannot reach Cloudflare is refused. It is
        tested with a stand-in for Cloudflare, so try your own keys before you invite anyone.
      </P>

      <H2 id="run-beta-upgrade" />
      <P>Back up before every upgrade. With Docker Compose, start Egg, then run this from the repository folder:</P>
      <CodeBlock label="Upgrade with a backup first" code={"sh deploy/upgrade.sh"} />
      <P>
        It backs up the database, stops if the backup fails, pulls the new code, builds and restarts. Without Compose,
        stop Egg, run <C>pnpm run backup</C>, <C>git pull</C>, <C>pnpm install</C>, <C>pnpm build</C> and{" "}
        <C>pnpm start</C> from <C>web/</C>.
      </P>
      <List>
        <li>Database changes apply when Egg starts. Older code cannot use a newer database.</li>
        <li>
          To go back, check out the old version, stop the app and worker, restore the backup with{" "}
          <C>sh deploy/restore.sh backups/&lt;file&gt;.db.gz</C>, then start again.
        </li>
        <li>Read the release notes in <ExternalLink href={repoLink("docs/release-notes")}>docs/release-notes</ExternalLink> first.</li>
        <li>Upgrading a copy that holds real data has not been rehearsed. Try yours on a copy first.</li>
      </List>
    </Section>
  ),
};
