import { rmSync } from "node:fs";
import { eq } from "drizzle-orm";
import { audit } from "@/server/audit";
import { ArchiveError, inspectArchive } from "@/server/builds/archive-check";
import {
  attachArchiveUpload,
  discardUpload,
  eventLog,
  GithubBuildError,
  reserveUploadSlot,
  streamArchiveToFile,
  sweepUploads,
  waitForUpload,
} from "@/server/builds/uploads";
import { getDb, schema } from "@/server/db";
import type { BuildResult } from "@/server/deploy/build";
import { assertAppNotStopped } from "@/server/deploy/app-state";
import { enqueueDeployment, getProjectForUser } from "@/server/projects";
import { resolveRuntime, type RuntimeInput } from "@/server/deploy/runtime";
import { HttpError } from "@/server/http";

export const MAX_DEPLOY_ARCHIVE_BYTES = 64 * 1024 * 1024;
const DEFAULT_ARCHIVE_WAIT_MS = 2 * 60_000;
const DEFAULT_ARCHIVE_POLL_MS = 1_000;

/** Prepare a user-supplied source archive for the worker's existing build path. */
export async function receiveUploadedArchive(a: {
  deploymentId: string;
  runtime: RuntimeInput;
  log: { info: (m: string) => void; warn: (m: string) => void };
  signal?: AbortSignal;
  isCanceled?: () => Promise<boolean>;
  wait?: { timeoutMs?: number; pollMs?: number };
}): Promise<BuildResult> {
  const got = await waitForUpload({
    deploymentId: a.deploymentId,
    commit: null,
    branch: "archive",
    source: "archive",
    timeoutMs: a.wait?.timeoutMs ?? DEFAULT_ARCHIVE_WAIT_MS,
    pollMs: a.wait?.pollMs ?? DEFAULT_ARCHIVE_POLL_MS,
    signal: a.signal,
    isCanceled: a.isCanceled,
    log: a.log,
  });
  try {
    const info = await inspectArchive(got.archivePath);
    a.log.info("The uploaded archive has " + info.entries.toLocaleString("en-US") + " entries and passed the path checks.");
    return {
      archivePath: got.archivePath,
      sha256: got.meta.sha256,
      sizeBytes: got.meta.bytes,
      commit: { sha: null, message: "Uploaded archive", author: "" },
      spec: resolveRuntime(a.runtime, info.files),
      files: info.files,
      workDir: "",
    };
  } catch (err) {
    discardUpload(a.deploymentId);
    if (err instanceof ArchiveError) throw new GithubBuildError("The uploaded archive was refused. " + err.message);
    throw err;
  }
}

/** Receive, enqueue and attach one raw gzip archive as a production deployment. */
export async function acceptArchiveUpload(a: {
  userId: string;
  projectId: string;
  body: ReadableStream<Uint8Array> | null;
  contentLength: number | null;
  maxBytes?: number;
  idleMs?: number;
  maxDurationMs?: number;
}): Promise<{ deploymentId: string }> {
  const maxBytes = Math.min(a.maxBytes ?? MAX_DEPLOY_ARCHIVE_BYTES, MAX_DEPLOY_ARCHIVE_BYTES);
  const project = await getProjectForUser(a.userId, a.projectId);
  if (project.buildLocation === "github") {
    throw new HttpError(409, "Projects configured to build on GitHub Actions cannot receive archive deployments.", "build_location_conflict");
  }
  if (project.prebuiltImage) {
    throw new HttpError(409, "Projects that deploy a prebuilt Compose image cannot receive source archives.", "build_location_conflict");
  }
  if (a.contentLength !== null && a.contentLength > maxBytes) {
    throw new HttpError(413, "That archive is too large.", "too_large");
  }
  // Refused before the upload is read: an archive deploys to production, which would start an app its owner stopped.
  await assertAppNotStopped(project.id);

  sweepUploads();
  const releaseSlot = reserveUploadSlot(project.id);
  let staged: { file: string; sha256: string; bytes: number } | undefined;
  let deploymentId: string | undefined;
  try {
    staged = await streamArchiveToFile(a.body, {
      maxBytes,
      idleMs: a.idleMs,
      maxDurationMs: a.maxDurationMs,
    });
    const deployment = await enqueueDeployment(project, {
      env: "production",
      source: "archive",
      branch: project.productionBranch,
      triggeredBy: a.userId,
    });
    deploymentId = deployment.id;
    attachArchiveUpload(deployment.id, staged.file, {
      sha256: staged.sha256,
      bytes: staged.bytes,
      branch: project.productionBranch,
    });
    await eventLog(
      deployment.id,
      "info",
      "Archive upload received (" + (staged.bytes / 1e6).toFixed(1) + " MB)."
    );
    await audit(a.userId, "deploy.archive", project.id, { bytes: staged.bytes });
    return { deploymentId: deployment.id };
  } catch (err) {
    if (staged) {
      try {
        rmSync(staged.file, { force: true });
      } catch {
        // Keep the original request error.
      }
    }
    if (deploymentId) {
      try {
        discardUpload(deploymentId);
        const db = await getDb();
        await db.delete(schema.deployments).where(eq(schema.deployments.id, deploymentId));
      } catch {
        // Keep the original request error; cleanup is best-effort after attach failures.
      }
    }
    throw err;
  } finally {
    releaseSlot();
  }
}
