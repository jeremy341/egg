export const REPO_URL = "https://github.com/jeremy341/egg";
export const NEST_GUIDES_URL = "https://guides.hackclub.app";

/** The host of the Hack Club Nest bastion. Servers on it get a `<name>.hackclub.app` address; every other host does not. */
export const NEST_BASTION_HOST = "hackclub.app";

/**
 * How a connected server is shown to people. A Nest container is `<name>.hackclub.app`.
 * Any other server is `<ssh user>@<host>`, which is the address someone would type into ssh.
 */
export function serverAddress(server: { host: string; nestUsername: string }): string {
  return server.host === NEST_BASTION_HOST
    ? `${server.nestUsername}.${NEST_BASTION_HOST}`
    : `${server.nestUsername}@${server.host}`;
}
