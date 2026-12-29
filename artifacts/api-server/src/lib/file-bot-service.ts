import { randomUUID } from "node:crypto";
import {
  link,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import path from "node:path";
import { logger } from "./logger.ts";
import {
  parseDurableVideoJob,
  type DurableVideoJob,
} from "./persisted-video-job.ts";
import {
  MAX_VIDEO_SUBMISSIONS_PER_USER_PER_DAY,
  MAX_VIDEO_SUBMISSIONS_PER_USER_PER_HOUR,
  VIDEO_SUBMISSION_DAY_MS,
  VIDEO_SUBMISSION_WINDOW_MS,
  type VideoSubmissionLimitResult,
} from "./video-submission-limits.ts";

export const MAX_SAVED_VIDEO_RESULTS = 10;
export const SAVED_VIDEO_RESULT_TTL_MS = 7 * 24 * 60 * 60 * 1_000;

const PROCESSED_UPDATE_TTL_MS = 48 * 60 * 60 * 1_000;
const WORKER_LEASE_TTL_MS = 90_000;
const STATE_SCHEMA_VERSION = 1;

export type SavedVideoResult = {
  id: string;
  chatId: number;
  userId: number;
  fileId: string;
  fileName: string;
  fileSize: number;
  sourceFingerprint: string;
  createdAt: number;
};

type DuplicateEntry =
  | { state: "processing"; createdAt: number }
  | { state: "completed"; createdAt: number; result: SavedVideoResult };

type StoredDuplicate = {
  entry: DuplicateEntry;
  expiresAt: number;
};

export type DuplicateReservation =
  { reserved: true } | { reserved: false; entry: DuplicateEntry | null };

type PersistentBotState = {
  schemaVersion: number;
  durableVideoJobs: Record<string, DurableVideoJob>;
  durableVideoJobSequence: number;
  pollingOffset: number;
  processedUpdates: Record<string, number>;
  submissions: Record<string, number[]>;
  duplicates: Record<string, StoredDuplicate>;
  results: Record<string, SavedVideoResult[]>;
  metrics: Record<string, string>;
};

function emptyState(): PersistentBotState {
  return {
    schemaVersion: STATE_SCHEMA_VERSION,
    durableVideoJobs: {},
    durableVideoJobSequence: 0,
    pollingOffset: 0,
    processedUpdates: {},
    submissions: {},
    duplicates: {},
    results: {},
    metrics: {},
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasErrorCode(error: unknown, code: string): boolean {
  return isRecord(error) && "code" in error && error["code"] === code;
}

function parsePersistentState(contents: string): PersistentBotState {
  let value: unknown;
  try {
    value = JSON.parse(contents);
  } catch {
    throw new Error("The persistent bot state file contains invalid JSON.");
  }
  if (
    !isRecord(value) ||
    value.schemaVersion !== STATE_SCHEMA_VERSION ||
    !isRecord(value.durableVideoJobs) ||
    !Number.isSafeInteger(value.durableVideoJobSequence) ||
    !Number.isSafeInteger(value.pollingOffset) ||
    !isRecord(value.processedUpdates) ||
    !isRecord(value.submissions) ||
    !isRecord(value.duplicates) ||
    !isRecord(value.results) ||
    !isRecord(value.metrics) ||
    Object.entries(value.durableVideoJobs).some(([id, job]) => {
      const parsed = parseDurableVideoJob(JSON.stringify(job));
      return !parsed || parsed.id !== id;
    }) ||
    Object.values(value.processedUpdates).some(
      (expiresAt) => !Number.isSafeInteger(expiresAt),
    ) ||
    Object.values(value.submissions).some(
      (timestamps) =>
        !Array.isArray(timestamps) ||
        timestamps.some((timestamp) => !Number.isSafeInteger(timestamp)),
    ) ||
    Object.values(value.duplicates).some(
      (duplicate) => !isStoredDuplicate(duplicate),
    ) ||
    Object.values(value.results).some(
      (results) =>
        !Array.isArray(results) ||
        results.some((result) => !isSavedVideoResult(result)),
    ) ||
    Object.values(value.metrics).some((metric) => typeof metric !== "string")
  ) {
    throw new Error("The persistent bot state file has an invalid structure.");
  }
  return value as PersistentBotState;
}

export function isSavedVideoResult(value: unknown): value is SavedVideoResult {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === "string" &&
    Number.isSafeInteger(value.chatId) &&
    Number.isSafeInteger(value.userId) &&
    typeof value.fileId === "string" &&
    typeof value.fileName === "string" &&
    typeof value.fileSize === "number" &&
    Number.isFinite(value.fileSize) &&
    typeof value.sourceFingerprint === "string" &&
    Number.isSafeInteger(value.createdAt)
  );
}

export function selectRetainedVideoResults(
  existing: SavedVideoResult[],
  newest: SavedVideoResult,
  now = Date.now(),
): { retained: SavedVideoResult[]; evicted: SavedVideoResult[] } {
  const valid = existing.filter(
    (result) =>
      isSavedVideoResult(result) &&
      result.createdAt > now - SAVED_VIDEO_RESULT_TTL_MS,
  );
  const retained = [newest, ...valid]
    .filter(
      (result, index, all) =>
        all.findIndex((candidate) => candidate.id === result.id) === index,
    )
    .slice(0, MAX_SAVED_VIDEO_RESULTS);
  const retainedIds = new Set(retained.map((result) => result.id));
  return {
    retained,
    evicted: [...existing, newest].filter(
      (result) => !retainedIds.has(result.id),
    ),
  };
}

function duplicateKey(
  chatId: number,
  userId: number,
  fingerprint: string,
): string {
  return `${chatId}:${userId}:${fingerprint}`;
}

function parseResultList(value: unknown): SavedVideoResult[] {
  return Array.isArray(value) ? value.filter(isSavedVideoResult) : [];
}

function pruneExpiredState(state: PersistentBotState, now: number): void {
  for (const [userId, timestamps] of Object.entries(state.submissions)) {
    const recent = timestamps.filter(
      (timestamp) =>
        timestamp > now - VIDEO_SUBMISSION_DAY_MS && timestamp <= now,
    );
    if (recent.length === 0) delete state.submissions[userId];
    else state.submissions[userId] = recent;
  }
  for (const [updateId, expiresAt] of Object.entries(state.processedUpdates)) {
    if (expiresAt <= now) delete state.processedUpdates[updateId];
  }
  for (const [key, duplicate] of Object.entries(state.duplicates)) {
    if (duplicate.expiresAt <= now) delete state.duplicates[key];
  }
  for (const [userId, results] of Object.entries(state.results)) {
    const retained = parseResultList(results).filter(
      (result) => result.createdAt > now - SAVED_VIDEO_RESULT_TTL_MS,
    );
    if (retained.length === 0) delete state.results[userId];
    else state.results[userId] = retained.slice(0, MAX_SAVED_VIDEO_RESULTS);
  }
}

function isStoredDuplicate(value: unknown): value is StoredDuplicate {
  if (!isRecord(value) || !isRecord(value.entry)) return false;
  const entry = value.entry;
  const validEntry =
    (entry.state === "processing" &&
      typeof entry.createdAt === "number" &&
      Number.isSafeInteger(entry.createdAt)) ||
    (entry.state === "completed" &&
      typeof entry.createdAt === "number" &&
      Number.isSafeInteger(entry.createdAt) &&
      isSavedVideoResult(entry.result));
  return (
    validEntry &&
    typeof value.expiresAt === "number" &&
    Number.isSafeInteger(value.expiresAt)
  );
}

function leaseOwner(contents: string): { ownerId: string; expiresAt: number } {
  let value: unknown;
  try {
    value = JSON.parse(contents);
  } catch {
    throw new Error("The persistent bot worker lease contains invalid JSON.");
  }
  if (
    !isRecord(value) ||
    typeof value.ownerId !== "string" ||
    typeof value.expiresAt !== "number" ||
    !Number.isSafeInteger(value.expiresAt)
  ) {
    throw new Error(
      "The persistent bot worker lease has an invalid structure.",
    );
  }
  return { ownerId: value.ownerId, expiresAt: value.expiresAt };
}

export class FileBotService {
  readonly #stateFile: string;
  readonly #workerLeaseFile: string;
  readonly #workerLeaseReclaimFile: string;
  #state = emptyState();
  #operationQueue: Promise<void> = Promise.resolve();
  #connected = false;

  constructor(stateFile: string) {
    this.#stateFile = path.resolve(stateFile);
    this.#workerLeaseFile = path.join(
      path.dirname(this.#stateFile),
      "worker-lease.json",
    );
    this.#workerLeaseReclaimFile = `${this.#workerLeaseFile}.reclaim`;
  }

  async connect(): Promise<void> {
    if (this.#connected) return;
    await mkdir(path.dirname(this.#stateFile), { recursive: true });
    try {
      this.#state = parsePersistentState(
        await readFile(this.#stateFile, "utf8"),
      );
    } catch (error) {
      if (!hasErrorCode(error, "ENOENT")) throw error;
      this.#state = emptyState();
      await this.#writeState(this.#state);
    }
    this.#connected = true;
  }

  async disconnect(): Promise<void> {
    await this.#operationQueue;
    this.#connected = false;
  }

  async acquireWorkerLease(ownerId: string): Promise<boolean> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const temporaryFile = `${this.#workerLeaseFile}.${randomUUID()}.tmp`;
      const handle = await open(temporaryFile, "wx", 0o600);
      try {
        await handle.writeFile(
          JSON.stringify({
            ownerId,
            expiresAt: Date.now() + WORKER_LEASE_TTL_MS,
          }),
        );
        await handle.sync();
      } finally {
        await handle.close();
      }
      try {
        await link(temporaryFile, this.#workerLeaseFile);
        await rm(temporaryFile, { force: true });
        return true;
      } catch (error) {
        await rm(temporaryFile, { force: true });
        if (!hasErrorCode(error, "EEXIST")) throw error;
      }

      const current = await readFile(this.#workerLeaseFile, "utf8").catch(
        (error: unknown) => {
          if (hasErrorCode(error, "ENOENT")) return null;
          throw error;
        },
      );
      if (current === null) continue;
      let lease: { ownerId: string; expiresAt: number };
      try {
        lease = leaseOwner(current);
      } catch (error) {
        const leaseStats = await stat(this.#workerLeaseFile);
        if (Date.now() - leaseStats.mtimeMs <= WORKER_LEASE_TTL_MS) {
          throw error;
        }
        lease = { ownerId: "", expiresAt: 0 };
      }
      if (lease.expiresAt > Date.now()) return false;
      let reclaimHandle: Awaited<ReturnType<typeof open>>;
      try {
        reclaimHandle = await open(this.#workerLeaseReclaimFile, "wx", 0o600);
      } catch (error) {
        if (!hasErrorCode(error, "EEXIST")) throw error;
        const reclaimStats = await stat(this.#workerLeaseReclaimFile).catch(
          (statError: unknown) => {
            if (hasErrorCode(statError, "ENOENT")) return null;
            throw statError;
          },
        );
        if (!reclaimStats) continue;
        if (Date.now() - reclaimStats.mtimeMs > WORKER_LEASE_TTL_MS) {
          await rm(this.#workerLeaseReclaimFile, { force: true });
          continue;
        }
        return false;
      }
      try {
        const latest = await readFile(this.#workerLeaseFile, "utf8").catch(
          (readError: unknown) => {
            if (hasErrorCode(readError, "ENOENT")) return null;
            throw readError;
          },
        );
        if (latest !== null) {
          try {
            if (leaseOwner(latest).expiresAt > Date.now()) return false;
          } catch {
            const leaseStats = await stat(this.#workerLeaseFile);
            if (Date.now() - leaseStats.mtimeMs <= WORKER_LEASE_TTL_MS) {
              throw new Error(
                "The persistent bot worker lease has an invalid structure.",
              );
            }
          }
          await rm(this.#workerLeaseFile, { force: true });
        }
      } finally {
        await reclaimHandle.close();
        await rm(this.#workerLeaseReclaimFile, { force: true });
      }
    }
    return false;
  }

  async renewWorkerLease(ownerId: string): Promise<boolean> {
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(this.#workerLeaseFile, "r+");
    } catch (error) {
      if (hasErrorCode(error, "ENOENT")) return false;
      throw error;
    }
    try {
      const lease = leaseOwner(await handle.readFile("utf8"));
      if (lease.ownerId !== ownerId || lease.expiresAt <= Date.now()) {
        return false;
      }
      await handle.truncate(0);
      await handle.writeFile(
        JSON.stringify({
          ownerId,
          expiresAt: Date.now() + WORKER_LEASE_TTL_MS,
        }),
      );
      await handle.sync();
    } finally {
      await handle.close();
    }
    return true;
  }

  async releaseWorkerLease(ownerId: string): Promise<void> {
    let current: string;
    try {
      current = await readFile(this.#workerLeaseFile, "utf8");
    } catch (error) {
      if (hasErrorCode(error, "ENOENT")) return;
      throw error;
    }
    if (leaseOwner(current).ownerId === ownerId) {
      await rm(this.#workerLeaseFile, { force: true });
    }
  }

  async recordVideoSubmission(
    userId: number,
  ): Promise<VideoSubmissionLimitResult> {
    return this.#mutate((state) => {
      const now = Date.now();
      const key = String(userId);
      const timestamps = (state.submissions[key] ?? []).filter(
        (timestamp) =>
          timestamp > now - VIDEO_SUBMISSION_DAY_MS && timestamp <= now,
      );
      const hourly = timestamps.filter(
        (timestamp) => timestamp > now - VIDEO_SUBMISSION_WINDOW_MS,
      );
      if (hourly.length >= MAX_VIDEO_SUBMISSIONS_PER_USER_PER_HOUR) {
        state.submissions[key] = timestamps;
        const retryAfterMs = Math.max(
          1,
          (hourly[0] ?? now) + VIDEO_SUBMISSION_WINDOW_MS - now,
        );
        return { allowed: false, limit: "hour", retryAfterMs };
      }
      if (timestamps.length >= MAX_VIDEO_SUBMISSIONS_PER_USER_PER_DAY) {
        state.submissions[key] = timestamps;
        const retryAfterMs = Math.max(
          1,
          (timestamps[0] ?? now) + VIDEO_SUBMISSION_DAY_MS - now,
        );
        return { allowed: false, limit: "day", retryAfterMs };
      }
      timestamps.push(now);
      state.submissions[key] = timestamps;
      return { allowed: true, retryAfterMs: 0 };
    });
  }

  async saveDurableVideoJob(
    job: Omit<DurableVideoJob, "order">,
  ): Promise<DurableVideoJob> {
    return this.#mutate((state) => {
      const existing = state.durableVideoJobs[job.id];
      const order = existing?.order ?? (state.durableVideoJobSequence += 1);
      const durableJob: DurableVideoJob = { ...job, order };
      state.durableVideoJobs[job.id] = durableJob;
      return durableJob;
    });
  }

  async listDurableVideoJobs(): Promise<DurableVideoJob[]> {
    return this.#mutate((state) => {
      const jobs: DurableVideoJob[] = [];
      for (const [id, value] of Object.entries(state.durableVideoJobs)) {
        const job = parseDurableVideoJob(JSON.stringify(value));
        if (!job || job.id !== id) {
          logger.warn(
            { jobId: id },
            "Removed invalid persistent video job metadata",
          );
          delete state.durableVideoJobs[id];
          continue;
        }
        jobs.push(job);
      }
      return jobs.sort((left, right) => left.order - right.order);
    });
  }

  async removeDurableVideoJob(id: string): Promise<void> {
    await this.#mutate((state) => {
      delete state.durableVideoJobs[id];
    });
  }

  async getPollingOffset(): Promise<number> {
    return this.#read((state) => state.pollingOffset);
  }

  async setPollingOffset(offset: number): Promise<void> {
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new RangeError(
        "Telegram polling offset must be a non-negative integer.",
      );
    }
    await this.#mutate((state) => {
      state.pollingOffset = offset;
    });
  }

  async isUpdateProcessed(updateId: number): Promise<boolean> {
    return this.#read(
      (state) => (state.processedUpdates[String(updateId)] ?? 0) > Date.now(),
    );
  }

  async markUpdateProcessed(updateId: number): Promise<void> {
    await this.#mutate((state) => {
      const now = Date.now();
      for (const [id, expiresAt] of Object.entries(state.processedUpdates)) {
        if (expiresAt <= now) delete state.processedUpdates[id];
      }
      state.processedUpdates[String(updateId)] = now + PROCESSED_UPDATE_TTL_MS;
    });
  }

  async startMonitoring(): Promise<void> {
    await this.#mutate((state) => {
      const now = Date.now();
      state.metrics = {
        ...state.metrics,
        startedAt: String(now),
        heartbeatAt: String(now),
        health: "starting",
        activeJobId: "",
        activeProgress: "0",
        queueLength: "0",
        preparingCount: "0",
        readyCount: "0",
        restartCount: String(Number(state.metrics["restartCount"] ?? 0) + 1),
      };
    });
  }

  async setHealth(health: "starting" | "healthy" | "stopping"): Promise<void> {
    await this.#mutate((state) => {
      state.metrics["health"] = health;
      state.metrics["heartbeatAt"] = String(Date.now());
    });
  }

  async recordUpdate(updateType: string): Promise<void> {
    await this.#mutate((state) => {
      incrementMetric(state, "updatesReceived");
      incrementMetric(state, `updates:${updateType}`);
      state.metrics["heartbeatAt"] = String(Date.now());
    });
  }

  async setJobState(
    queueLength: number,
    activeJobId = "",
    progress = 0,
    preparingCount = 0,
    readyCount = 0,
  ): Promise<void> {
    await this.#mutate((state) => {
      Object.assign(state.metrics, {
        queueLength: String(queueLength),
        preparingCount: String(preparingCount),
        readyCount: String(readyCount),
        activeJobId,
        activeProgress: String(
          Math.max(0, Math.min(100, Math.floor(progress))),
        ),
        heartbeatAt: String(Date.now()),
      });
    });
  }

  async recordJobFinished(
    outcome: "completed" | "failed" | "cancelled",
  ): Promise<void> {
    await this.#mutate((state) => {
      const counter = `jobs${outcome[0]?.toUpperCase()}${outcome.slice(1)}`;
      incrementMetric(state, counter);
      Object.assign(state.metrics, {
        activeJobId: "",
        activeProgress: "0",
        heartbeatAt: String(Date.now()),
      });
    });
  }

  async recordError(code: string, source: string): Promise<void> {
    await this.#mutate((state) => {
      incrementMetric(state, "errors");
      Object.assign(state.metrics, {
        lastErrorCode: code.slice(0, 80),
        lastErrorSource: source.slice(0, 40),
        lastErrorAt: String(Date.now()),
        heartbeatAt: String(Date.now()),
      });
    });
  }

  async recordDuplicate(): Promise<void> {
    await this.#mutate((state) => {
      incrementMetric(state, "duplicatesSkipped");
    });
  }

  async getMonitoringReport(): Promise<string> {
    return this.#read((state) => {
      const metrics = state.metrics;
      const startedAt = Number(metrics["startedAt"]);
      const heartbeatAt = Number(metrics["heartbeatAt"]);
      const activeJobId = metrics["activeJobId"] || "";
      const errorAt = Number(metrics["lastErrorAt"]);
      const uptimeSeconds = Number.isSafeInteger(startedAt)
        ? Math.max(0, Math.floor((Date.now() - startedAt) / 1_000))
        : 0;

      return [
        "Persistent bot monitor",
        "Storage: Railway volume file",
        `Bot health: ${metrics["health"] ?? "unknown"}`,
        `Process uptime: ${formatUptime(uptimeSeconds)}`,
        `Restarts: ${metrics["restartCount"] ?? "0"}`,
        `Telegram updates: ${metrics["updatesReceived"] ?? "0"}`,
        `Jobs completed / failed / cancelled: ${metrics["jobsCompleted"] ?? "0"} / ${metrics["jobsFailed"] ?? "0"} / ${metrics["jobsCancelled"] ?? "0"}`,
        `Duplicate submissions skipped: ${metrics["duplicatesSkipped"] ?? "0"}`,
        `Queue length: ${metrics["queueLength"] ?? "0"}`,
        `Preparing / ready videos: ${metrics["preparingCount"] ?? "0"} / ${metrics["readyCount"] ?? "0"}`,
        `Active job: ${activeJobId ? `${activeJobId.slice(0, 8)} · ${metrics["activeProgress"] ?? "0"}%` : "none"}`,
        `Recorded errors: ${metrics["errors"] ?? "0"}`,
        `Last heartbeat: ${formatTimestamp(heartbeatAt)}`,
        `Last error: ${metrics["lastErrorCode"] ? `${metrics["lastErrorCode"]} (${metrics["lastErrorSource"] ?? "unknown"} · ${formatTimestamp(errorAt)})` : "none"}`,
      ].join("\n");
    });
  }

  async reserveDuplicate(
    chatId: number,
    userId: number,
    fingerprint: string,
  ): Promise<DuplicateReservation> {
    return this.#mutate((state) => {
      const key = duplicateKey(chatId, userId, fingerprint);
      const now = Date.now();
      const existing = state.duplicates[key];
      if (existing && existing.expiresAt > now) {
        return { reserved: false, entry: existing.entry };
      }
      state.duplicates[key] = {
        entry: { state: "processing", createdAt: now },
        expiresAt: now + SAVED_VIDEO_RESULT_TTL_MS,
      };
      return { reserved: true };
    });
  }

  async completeDuplicate(result: SavedVideoResult): Promise<void> {
    await this.#mutate((state) => {
      state.duplicates[
        duplicateKey(result.chatId, result.userId, result.sourceFingerprint)
      ] = {
        entry: {
          state: "completed",
          createdAt: result.createdAt,
          result,
        },
        expiresAt: result.createdAt + SAVED_VIDEO_RESULT_TTL_MS,
      };
    });
  }

  async releaseDuplicate(
    chatId: number,
    userId: number,
    fingerprint: string | undefined,
  ): Promise<void> {
    if (!fingerprint) return;
    await this.#mutate((state) => {
      delete state.duplicates[duplicateKey(chatId, userId, fingerprint)];
    });
  }

  async saveVideoResult(
    result: Omit<SavedVideoResult, "id">,
  ): Promise<SavedVideoResult> {
    return this.#mutate((state) => {
      const saved: SavedVideoResult = { ...result, id: randomUUID() };
      const key = String(saved.userId);
      const existing = parseResultList(state.results[key]);
      const { retained, evicted } = selectRetainedVideoResults(existing, saved);
      state.results[key] = retained;
      for (const previous of evicted) {
        if (previous.sourceFingerprint !== saved.sourceFingerprint) {
          delete state.duplicates[
            duplicateKey(
              previous.chatId,
              previous.userId,
              previous.sourceFingerprint,
            )
          ];
        }
      }
      return saved;
    });
  }

  async listVideoResults(
    chatId: number,
    userId: number,
  ): Promise<SavedVideoResult[]> {
    return this.#mutate((state) => {
      const key = String(userId);
      const existing = parseResultList(state.results[key]);
      const valid = existing
        .filter(
          (result) => result.createdAt > Date.now() - SAVED_VIDEO_RESULT_TTL_MS,
        )
        .slice(0, MAX_SAVED_VIDEO_RESULTS);
      state.results[key] = valid;
      return valid.filter((result) => result.chatId === chatId);
    });
  }

  async touchHeartbeat(): Promise<void> {
    await this.#mutate((state) => {
      state.metrics["heartbeatAt"] = String(Date.now());
    });
  }

  async clearInProgressDuplicates(
    retainedReservations: ReadonlySet<string> = new Set(),
  ): Promise<void> {
    await this.#mutate((state) => {
      const now = Date.now();
      for (const [key, duplicate] of Object.entries(state.duplicates)) {
        if (
          !isStoredDuplicate(duplicate) ||
          duplicate.expiresAt <= now ||
          (duplicate.entry.state === "processing" &&
            !retainedReservations.has(key))
        ) {
          delete state.duplicates[key];
        }
      }
    });
  }

  #read<T>(operation: (state: PersistentBotState) => T): Promise<T> {
    return this.#run(operation, false);
  }

  #mutate<T>(operation: (state: PersistentBotState) => T): Promise<T> {
    return this.#run(operation, true);
  }

  #run<T>(
    operation: (state: PersistentBotState) => T,
    persist: boolean,
  ): Promise<T> {
    if (!this.#connected) {
      return Promise.reject(
        new Error("Persistent bot state is not connected."),
      );
    }
    const result = this.#operationQueue.then(async () => {
      const next = structuredClone(this.#state);
      if (persist) pruneExpiredState(next, Date.now());
      const value = operation(next);
      if (persist) await this.#writeState(next);
      this.#state = next;
      return value;
    });
    this.#operationQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async #writeState(state: PersistentBotState): Promise<void> {
    const temporaryFile = `${this.#stateFile}.${randomUUID()}.tmp`;
    const handle = await open(temporaryFile, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify(state));
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await rename(temporaryFile, this.#stateFile);
    } catch (error) {
      await rm(temporaryFile, { force: true });
      throw error;
    }
  }
}

function incrementMetric(state: PersistentBotState, name: string): void {
  state.metrics[name] = String(Number(state.metrics[name] ?? 0) + 1);
}

export function formatUptime(seconds: number): string {
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  const remainingSeconds = seconds % 60;
  return [
    ...(days ? [`${days}d`] : []),
    ...(hours || days ? [`${hours}h`] : []),
    ...(minutes || hours || days ? [`${minutes}m`] : []),
    `${remainingSeconds}s`,
  ].join(" ");
}

function formatTimestamp(timestamp: number): string {
  return Number.isSafeInteger(timestamp) && timestamp > 0
    ? new Date(timestamp).toISOString()
    : "never";
}
