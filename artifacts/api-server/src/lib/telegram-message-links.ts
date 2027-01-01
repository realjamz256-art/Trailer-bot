import { findHttpUrl } from "./remote-video-download.ts";

export type TelegramMessageEntity = {
  type: string;
  offset: number;
  length: number;
  url?: string;
};

export type TelegramMessageLinksInput = {
  text?: string;
  entities?: TelegramMessageEntity[];
  caption?: string;
  captionEntities?: TelegramMessageEntity[];
  includeCaption?: boolean;
};

type LinkCandidate = {
  offset: number;
  url: string;
};

function getCandidates(
  text: string | undefined,
  entities: TelegramMessageEntity[] | undefined,
): LinkCandidate[] {
  if (!text) return [];
  const candidates: LinkCandidate[] = [];

  for (const entity of entities ?? []) {
    if (
      !Number.isSafeInteger(entity.offset) ||
      !Number.isSafeInteger(entity.length) ||
      entity.offset < 0 ||
      entity.length <= 0 ||
      entity.offset + entity.length > text.length
    ) {
      continue;
    }
    if (
      entity.type === "text_link" &&
      typeof entity.url === "string" &&
      entity.url.length > 0
    ) {
      candidates.push({ offset: entity.offset, url: entity.url });
    } else if (entity.type === "url") {
      candidates.push({
        offset: entity.offset,
        url: text.slice(entity.offset, entity.offset + entity.length),
      });
    }
  }

  const expression = /https?:\/\/[^\s<>"']+/giu;
  for (const match of text.matchAll(expression)) {
    if (match.index != null) {
      candidates.push({ offset: match.index, url: match[0] });
    }
  }
  return candidates.sort((left, right) => left.offset - right.offset);
}

export function extractTelegramMessageUrls(
  message: TelegramMessageLinksInput,
): string[] {
  const candidates = [
    ...getCandidates(message.text, message.entities),
    ...(message.includeCaption === false
      ? []
      : getCandidates(message.caption, message.captionEntities)),
  ];
  const urls: string[] = [];
  const seen = new Set<string>();

  for (const candidate of candidates) {
    const url = findHttpUrl(candidate.url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    urls.push(url);
  }
  return urls;
}
