// CLI group "orgs". Orchard source files: org, org_registry.
// Each export is consumed by web/scripts/egg-cli.mjs. Owned by one child at a time.
// commands: registry entries { name, args, options?, required?, description, runner }.
// runners: async (nest, args, flags, out, deps, fail, kit) => void. Use kit for printData, table, clean, dash, json, redactSecrets, UsageError, Failure.
// optionTypes: { "option-name": "flag" | "value" } for options this group adds.
export const commands = [
  { name: "orgs list", args: [], description: "List the organizations available to the signed-in user.", runner: "orgsList" },
  { name: "orgs get", args: [], options: ["org"], description: "Show an organization selected with --org or the current organization scope.", runner: "orgsGet" },
  { name: "orgs registry list", args: [], description: "List your private registry logins without revealing passwords.", runner: "orgsRegistryList" },
  {
    name: "orgs registry set",
    args: ["registry"],
    options: ["username", "password", "password-stdin"],
    description: "Add or replace a private registry login on your account. For logins shared by an organization's projects, use orgs shared-registry set.",
    runner: "orgsRegistrySet",
  },
  {
    name: "orgs registry remove",
    args: ["id"],
    required: ["confirm"],
    options: ["confirm"],
    description: "Remove a registry login after confirming its exact registry host.",
    runner: "orgsRegistryRemove",
  },
  {
    name: "orgs shared-registry list",
    args: [],
    options: ["org"],
    description: "List an organization's registry logins, shared with its projects, without passwords. Owners and admins only.",
    runner: "orgsSharedRegistryList",
  },
  {
    name: "orgs shared-registry set",
    args: ["registry"],
    options: ["org", "username", "password", "password-stdin"],
    description: "Add or replace an organization's registry login, used by its projects. Owners and admins only; the password is write-only.",
    runner: "orgsSharedRegistrySet",
  },
  {
    name: "orgs shared-registry remove",
    args: ["registry"],
    required: ["confirm"],
    options: ["org", "confirm"],
    description: "Remove an organization's registry login after confirming its exact registry host. Owners and admins only.",
    runner: "orgsSharedRegistryRemove",
  },
];

export const runners = {
  async orgsList(nest, _args, flags, out, deps, _fail, kit) {
    const data = await nest.listOrganizations();
    return printSafe(data, flags, deps, out, (visible) => {
      const organizations = organizationRows(visible);
      return organizations.length === 0
        ? "No organizations available.\n"
        : kit.table(
          ["ID", "SLUG", "NAME"],
          organizations.map((organization) => [
            kit.dash(kit.clean(organization.id)),
            kit.dash(kit.clean(organization.slug)),
            kit.dash(kit.clean(organization.name)),
          ])
        );
    }, kit);
  },

  async orgsGet(nest, _args, flags, out, deps, _fail, kit) {
    const organization = await resolveOrganization(nest, flags.org, kit);
    return printSafe(organization, flags, deps, out, (visible) => [
      `ID    ${kit.dash(kit.clean(visible.id))}`,
      `Slug  ${kit.dash(kit.clean(visible.slug))}`,
      `Name  ${kit.dash(kit.clean(visible.name))}`,
      "",
    ].join("\n"), kit);
  },

  async orgsSharedRegistryList(nest, _args, flags, out, deps, _fail, kit) {
    const organization = await resolveOrganization(nest, flags.org, kit);
    const { logins } = await nest.listOrgRegistryCredentials(organization.id);
    return printSafe(logins, flags, deps, out, (visible) => visible.length === 0
      ? "No shared registry logins.\n"
      : kit.table(
        ["REGISTRY", "USERNAME", "UPDATED"],
        visible.map((login) => [kit.dash(kit.clean(login.registry)), kit.dash(kit.clean(login.username)), kit.dash(kit.clean(login.updatedAt))])
      ), kit);
  },

  async orgsSharedRegistrySet(nest, [registry], flags, out, deps, _fail, kit) {
    if (flags.password !== undefined && flags.passwordStdin) {
      throw new kit.UsageError("Use either --password or --password-stdin, not both.");
    }
    if (!flags.username) throw new kit.UsageError("orgs shared-registry set needs --username.");
    const password = flags.passwordStdin ? await readPassword(deps.stdin ?? process.stdin, kit) : flags.password;
    if (password === undefined || password.length === 0) {
      throw new kit.UsageError("orgs shared-registry set needs --password or --password-stdin.");
    }
    const organization = await resolveOrganization(nest, flags.org, kit);
    let data;
    try {
      data = await nest.setOrgRegistryCredential(organization.id, registry, { username: flags.username, secret: password });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const sanitized = kit.redactSecrets({ password, message }, false);
      throw new kit.Failure(sanitized.message);
    }
    const saved = data?.saved ?? {};
    return printSafe({ success: true, registry: saved.registry ?? registry, username: saved.username ?? flags.username }, flags, deps, out,
      (visible) => `Updated the shared registry login for ${kit.clean(visible.registry)}.\n`, kit);
  },

  async orgsSharedRegistryRemove(nest, [registry], flags, out, deps, _fail, kit) {
    if (flags.confirm !== registry) {
      throw new kit.UsageError(`Pass --confirm with the exact registry host: ${kit.clean(registry)}`);
    }
    const organization = await resolveOrganization(nest, flags.org, kit);
    await nest.deleteOrgRegistryCredential(organization.id, registry);
    return printSafe({ success: true, registry }, flags, deps, out, (visible) => `Removed the shared registry login for ${kit.clean(visible.registry)}.\n`, kit);
  },

  async orgsRegistryList(nest, _args, flags, out, deps, _fail, kit) {
    const { credentials } = await nest.listRegistryCredentials();
    return printSafe(credentials, flags, deps, out, (visible) => visible.length === 0
      ? "No registry credentials configured.\n"
      : kit.table(
        ["ID", "REGISTRY", "USERNAME"],
        visible.map((credential) => [
          kit.dash(kit.clean(credential.id)),
          kit.dash(kit.clean(credential.host)),
          kit.dash(kit.clean(credential.username)),
        ])
      ), kit);
  },

  async orgsRegistrySet(nest, [registry], flags, out, deps, _fail, kit) {
    if (flags.password !== undefined && flags.passwordStdin) {
      throw new kit.UsageError("Use either --password or --password-stdin, not both.");
    }
    if (!flags.username) throw new kit.UsageError("orgs registry set needs --username.");
    const password = flags.passwordStdin ? await readPassword(deps.stdin ?? process.stdin, kit) : flags.password;
    if (password === undefined || password.length === 0) {
      throw new kit.UsageError("orgs registry set needs --password or --password-stdin.");
    }
    let data;
    try {
      data = await nest.setRegistryCredential({ host: registry, username: flags.username, password });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const sanitized = kit.redactSecrets({ password, message }, false);
      throw new kit.Failure(sanitized.message);
    }
    const result = data?.credential ?? data;
    return printSafe({
      success: true,
      registry: result?.host ?? registry,
      username: result?.username ?? flags.username,
    }, flags, deps, out, (visible) => `Updated registry login for ${kit.clean(visible.registry)}.\n`, kit);
  },

  async orgsRegistryRemove(nest, [credentialId], flags, out, deps, _fail, kit) {
    const { credentials } = await nest.listRegistryCredentials();
    const credential = credentials.find((entry) => entry.id === credentialId);
    if (!credential) throw new kit.Failure(`No registry credential with id "${credentialId}".`);
    if (flags.confirm !== credential.host) {
      throw new kit.UsageError(`Pass --confirm with the exact registry host: ${credential.host}`);
    }
    await nest.deleteRegistryCredential(credentialId, { confirmName: flags.confirm });
    return printSafe({ success: true, registry: credential.host }, flags, deps, out, (visible) => `Removed registry login for ${kit.clean(visible.registry)}.\n`, kit);
  },
};

export const optionTypes = {
  org: "value",
  username: "value",
  password: "value",
  "password-stdin": "flag",
};

function printSafe(data, flags, deps, out, render, kit) {
  return kit.printData(data, { ...flags, showSecrets: false }, deps, out, render);
}

function unwrapOrganization(data) {
  return data?.organization ?? data?.org ?? data;
}

function organizationRows(data) {
  return Array.isArray(data?.organizations) ? data.organizations : Array.isArray(data) ? data : [];
}

async function resolveOrganization(nest, selector, kit) {
  if (selector) return unwrapOrganization(await nest.getOrganization(selector));

  const organizations = organizationRows(await nest.listOrganizations());
  if (organizations.length !== 1) {
    throw new kit.UsageError("Pass --org to select an organization when the current scope is ambiguous.");
  }
  const current = organizations[0];
  const key = current.id ?? current.slug;
  if (!key) throw new kit.Failure("The current organization has no id or slug.");
  return unwrapOrganization(await nest.getOrganization(key));
}

async function readPassword(input, kit) {
  if (typeof input === "string") return input.replace(/\r?\n$/, "");
  if (!input || typeof input[Symbol.asyncIterator] !== "function") {
    throw new kit.UsageError("--password-stdin needs a readable standard input stream.");
  }
  let value = "";
  for await (const chunk of input) value += String(chunk);
  return value.replace(/\r?\n$/, "");
}
