import assert from "node:assert/strict";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { compressVideo } from "./video-processing.ts";

test("resumes at the first incomplete segment after an interrupted encode", async () => {
  const testDir = await mkdtemp(path.join(tmpdir(), "video-checkpoint-test-"));
  const binDir = path.join(testDir, "bin");
  const inputPath = path.join(testDir, "input.mp4");
  const outputPath = path.join(testDir, "output.mp4");
  const checkpointDirectory = path.join(testDir, "job");
  const callsPath = path.join(testDir, "ffmpeg-calls.txt");
  const threadsPath = path.join(testDir, "ffmpeg-threads.txt");
  const failMarkerPath = path.join(testDir, "fail-once");
  const audioCopyMarkerPath = path.join(testDir, "audio-copy-failed");
  const previous = {
    PATH: process.env["PATH"],
    CHECKPOINT_TEST_CALLS: process.env["CHECKPOINT_TEST_CALLS"],
    CHECKPOINT_TEST_THREADS: process.env["CHECKPOINT_TEST_THREADS"],
    CHECKPOINT_TEST_FAIL_MARKER: process.env["CHECKPOINT_TEST_FAIL_MARKER"],
    CHECKPOINT_TEST_AUDIO_COPY_MARKER:
      process.env["CHECKPOINT_TEST_AUDIO_COPY_MARKER"],
  };

  await mkdir(binDir, { recursive: true });
  await writeFile(inputPath, Buffer.alloc(10_000));
  await writeFile(
    path.join(binDir, "ffprobe"),
    `#!/bin/sh\nprintf '%s\\n' '{"streams":[{"width":1280,"height":720}],"format":{"duration":"125"}}'\n`,
  );
  await writeFile(
    path.join(binDir, "ffmpeg"),
    [
      "#!/bin/sh",
      'last=""',
      'for arg do last="$arg"; done',
      'printf "%s\\n" "$last" >> "$CHECKPOINT_TEST_CALLS"',
      'previous=""',
      'for arg do if [ "$previous" = "-threads" ]; then printf "%s\\n" "$arg" >> "$CHECKPOINT_TEST_THREADS"; fi; previous="$arg"; done',
      "copy_audio=0",
      'previous=""',
      'for arg do if [ "$previous" = "-c:a" ] && [ "$arg" = "copy" ]; then copy_audio=1; fi; previous="$arg"; done',
      'case "$last" in',
      "  *segment-*.mp4)",
      '    index="${last##*segment-}"',
      '    index="${index%%.*}"',
      '    if [ "$index" = "00001" ] && [ ! -e "$CHECKPOINT_TEST_FAIL_MARKER" ]; then',
      '      : > "$CHECKPOINT_TEST_FAIL_MARKER"',
      "      echo 'simulated interruption' >&2",
      "      exit 1",
      "    fi",
      "    printf 'segment' > \"$last\"",
      "    ;;",
      "  *output.mp4)",
      '    if [ "$copy_audio" = "1" ] && [ ! -e "$CHECKPOINT_TEST_AUDIO_COPY_MARKER" ]; then',
      '      printf "copy-failed" > "$CHECKPOINT_TEST_AUDIO_COPY_MARKER"',
      '      echo "simulated unsupported source audio codec" >&2',
      "      exit 1",
      "    fi",
      '    head -c 2000 /dev/zero > "$last"',
      "    ;;",
      '  *) printf "intermediate" > "$last" ;;',
      "esac",
      'printf "out_time_us=60000000\\nprogress=end\\n"',
    ].join("\n"),
  );
  await chmod(path.join(binDir, "ffprobe"), 0o700);
  await chmod(path.join(binDir, "ffmpeg"), 0o700);
  process.env["PATH"] = `${binDir}${path.delimiter}${previous.PATH ?? ""}`;
  process.env["CHECKPOINT_TEST_CALLS"] = callsPath;
  process.env["CHECKPOINT_TEST_THREADS"] = threadsPath;
  process.env["CHECKPOINT_TEST_FAIL_MARKER"] = failMarkerPath;
  process.env["CHECKPOINT_TEST_AUDIO_COPY_MARKER"] = audioCopyMarkerPath;

  const options = {
    inputPath,
    outputPath,
    checkpointDirectory,
    resolution: {
      label: "Same resolution",
      maxWidth: 1280,
      maxHeight: 720,
      preserveSourceDimensions: true,
    },
    onProcess: () => undefined,
    onVideoInfo: () => undefined,
    onProgress: () => undefined,
  };

  try {
    await assert.rejects(
      compressVideo(options),
      (error) => error?.code === "processing_failed",
    );
    const savedCheckpoint = JSON.parse(
      await readFile(path.join(checkpointDirectory, "checkpoint.json"), "utf8"),
    );
    assert.equal(savedCheckpoint.nextSegment, 1);

    const result = await compressVideo(options);
    assert.equal(result.outputBytes, 2_000);
    assert.equal(await readFile(audioCopyMarkerPath, "utf8"), "copy-failed");
    const calls = (await readFile(callsPath, "utf8")).trim().split("\n");
    assert.equal(
      calls.filter((call) => call.includes("segment-00000.partial.mp4")).length,
      1,
    );
    assert.equal(
      calls.filter((call) => call.includes("segment-00001.partial.mp4")).length,
      2,
    );
    assert.equal(
      calls.filter((call) => call.includes("segment-00002.partial.mp4")).length,
      1,
    );
    const threads = (await readFile(threadsPath, "utf8")).trim().split("\n");
    assert.deepEqual(threads, ["2", "2", "2", "2"]);
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(testDir, { recursive: true, force: true });
  }
});
