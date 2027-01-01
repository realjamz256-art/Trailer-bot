import assert from "node:assert/strict";
import test from "node:test";
import { extractTelegramMessageUrls } from "./telegram-message-links.ts";

test("extracts every inline and hidden Telegram text link in message order", () => {
  const text = "😀 Clip one https://cdn.example/one.mp4; Clip two";
  const hiddenLabel = "Clip two";
  const hiddenOffset = text.indexOf(hiddenLabel);

  assert.deepEqual(
    extractTelegramMessageUrls({
      text,
      entities: [
        {
          type: "url",
          offset: text.indexOf("https://"),
          length: "https://cdn.example/one.mp4".length,
        },
        {
          type: "text_link",
          offset: hiddenOffset,
          length: hiddenLabel.length,
          url: "https://cdn.example/two.mp4",
        },
      ],
    }),
    ["https://cdn.example/one.mp4", "https://cdn.example/two.mp4"],
  );
});

test("extracts multiple plain URLs even when Telegram omits entities", () => {
  assert.deepEqual(
    extractTelegramMessageUrls({
      text: "Try https://one.example/video.mp4, then https://two.example/clip.mp4!",
    }),
    ["https://one.example/video.mp4", "https://two.example/clip.mp4"],
  );
});

test("extracts caption links and ignores malformed or non-web entities", () => {
  assert.deepEqual(
    extractTelegramMessageUrls({
      caption: "See this clip",
      captionEntities: [
        {
          type: "text_link",
          offset: 0,
          length: 13,
          url: "https://cdn.example/caption.mp4",
        },
        {
          type: "url",
          offset: 100,
          length: 10,
        },
        {
          type: "text_link",
          offset: 0,
          length: 13,
          url: "file:///tmp/clip.mp4",
        },
      ],
    }),
    ["https://cdn.example/caption.mp4"],
  );
});

test("can ignore a video caption link when its attached video is the source", () => {
  assert.deepEqual(
    extractTelegramMessageUrls({
      caption: "Original: https://example.com/source.mp4",
      includeCaption: false,
    }),
    [],
  );
});
