import type { VideoResolution } from "./video-processing.ts";

export type PersistedPendingVideo = {
  id: string;
  key: string;
  userId: number;
  chatId: number;
  sourceMessageId: number;
  sourceUrl?: string;
  sourceFingerprint?: string;
  fileSize: number;
  fileName: string;
  filePath: string;
  statusMessageId: number;
  statusMessageIds: number[];
  statusFallbackSent?: boolean;
  expiresAt: number;
  durationSeconds?: number;
  sourceWidth: number;
  sourceHeight: number;
  awaitingCustomResolution?: boolean;
};

export type DurableVideoJob = {
  id: string;
  order: number;
  state: "ready" | "queued" | "active";
  pending: PersistedPendingVideo;
  resolution?: VideoResolution;
};

export function parseDurableVideoJob(value: string): DurableVideoJob | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !isRecord(parsed.pending)) return null;
  const pending = parsed.pending;
  if (
    typeof parsed.id !== "string" ||
    !/^[A-Za-z0-9_-]{1,80}$/u.test(parsed.id) ||
    parsed.id !== pending.id ||
    !isSafeInteger(parsed.order) ||
    (parsed.state !== "ready" &&
      parsed.state !== "queued" &&
      parsed.state !== "active") ||
    typeof pending.id !== "string" ||
    typeof pending.key !== "string" ||
    !isSafeInteger(pending.userId) ||
    !isSafeInteger(pending.chatId) ||
    !isSafeInteger(pending.sourceMessageId) ||
    !isNonNegativeNumber(pending.fileSize) ||
    typeof pending.fileName !== "string" ||
    typeof pending.filePath !== "string" ||
    !isSafeInteger(pending.statusMessageId) ||
    !Array.isArray(pending.statusMessageIds) ||
    !pending.statusMessageIds.every(isSafeInteger) ||
    (pending.statusFallbackSent !== undefined &&
      typeof pending.statusFallbackSent !== "boolean") ||
    !isSafeInteger(pending.expiresAt) ||
    !isSafeInteger(pending.sourceWidth) ||
    !isSafeInteger(pending.sourceHeight) ||
    (pending.sourceUrl !== undefined &&
      typeof pending.sourceUrl !== "string") ||
    (pending.sourceFingerprint !== undefined &&
      typeof pending.sourceFingerprint !== "string") ||
    (pending.durationSeconds !== undefined &&
      !isNonNegativeNumber(pending.durationSeconds)) ||
    (pending.awaitingCustomResolution !== undefined &&
      typeof pending.awaitingCustomResolution !== "boolean")
  ) {
    return null;
  }

  const record: DurableVideoJob = {
    id: parsed.id,
    order: parsed.order,
    state: parsed.state,
    pending: {
      id: pending.id,
      key: pending.key,
      userId: pending.userId,
      chatId: pending.chatId,
      sourceMessageId: pending.sourceMessageId,
      fileSize: pending.fileSize,
      fileName: pending.fileName,
      filePath: pending.filePath,
      statusMessageId: pending.statusMessageId,
      statusMessageIds: pending.statusMessageIds,
      ...(pending.statusFallbackSent === undefined
        ? {}
        : { statusFallbackSent: pending.statusFallbackSent }),
      expiresAt: pending.expiresAt,
      sourceWidth: pending.sourceWidth,
      sourceHeight: pending.sourceHeight,
      ...(pending.sourceUrl === undefined
        ? {}
        : { sourceUrl: pending.sourceUrl }),
      ...(pending.sourceFingerprint === undefined
        ? {}
        : { sourceFingerprint: pending.sourceFingerprint }),
      ...(pending.durationSeconds === undefined
        ? {}
        : { durationSeconds: pending.durationSeconds }),
      ...(pending.awaitingCustomResolution === undefined
        ? {}
        : { awaitingCustomResolution: pending.awaitingCustomResolution }),
    },
  };

  if (parsed.state !== "ready") {
    if (!isResolution(parsed.resolution)) return null;
    record.resolution = parsed.resolution;
  } else if (parsed.resolution !== undefined) {
    return null;
  }

  return record;
}

function isResolution(value: unknown): value is VideoResolution {
  return (
    isRecord(value) &&
    typeof value.label === "string" &&
    isSafeInteger(value.maxWidth) &&
    isSafeInteger(value.maxHeight) &&
    (value.shortSide === undefined || isSafeInteger(value.shortSide)) &&
    (value.preserveSourceDimensions === undefined ||
      typeof value.preserveSourceDimensions === "boolean")
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value);
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}
