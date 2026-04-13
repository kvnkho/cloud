# Cloud Agent Next — Image/File Part Support

## Background

The old `cloud-agent` service has a complete image pipeline:

1. Client sends `images: { path, files }` (R2 path prefix + filenames)
2. `streamKilocodeExecution` downloads images from R2 to sandbox via presigned URLs + curl
3. Downloaded paths are converted to `--attach=<path>` CLI arguments
4. CLI is invoked: `cat prompt | kilocode --mode=... --attach=/tmp/.../img1.png --attach=/tmp/.../img2.png`

`cloud-agent-next` accepts `images` in its API schemas and stores them in the execution plan, but **never uses them during execution**. The wrapper only accepts text parts, and `kilo-api.ts` explicitly strips non-text fields from parts before forwarding to the SDK.

## Current State (cloud-agent-next)

### What exists but is unused

| Component                   | File                          | Status                                  |
| --------------------------- | ----------------------------- | --------------------------------------- |
| `ImagesSchema` (Zod)        | `src/router/schemas.ts`       | Defined, accepted in API inputs         |
| `ExecutionPlan.images`      | `src/execution/types.ts`      | Type field exists, populated by planner |
| `downloadImagesToSandbox()` | `src/utils/image-download.ts` | Utility exists, never called            |
| `buildAttachArgs()`         | `src/utils/image-download.ts` | Utility exists, never called            |
| DO metadata `images` field  | `src/persistence/schemas.ts`  | Stored but unused in execution          |

### What actively blocks image support

| Component                     | File                            | Issue                                                                    |
| ----------------------------- | ------------------------------- | ------------------------------------------------------------------------ |
| `orchestrator.execute()`      | `src/execution/orchestrator.ts` | Ignores `plan.images` — only sends `plan.prompt` as string               |
| `WrapperPromptOptions.parts`  | `src/kilo/wrapper-client.ts`    | Type allows `data`/`mimeType` but orchestrator never sends parts         |
| `PromptBody.parts` (wrapper)  | `wrapper/src/server.ts`         | Typed as `Array<{ type: 'text'; text: string }>` — text only             |
| `sendPromptAsync()` (wrapper) | `wrapper/src/kilo-api.ts`       | Maps all parts to `{ type: 'text', text: p.text }` — strips file data    |
| `WrapperKiloClient` type      | `wrapper/src/kilo-api.ts`       | `parts` typed as `Array<{ type: string; text: string }>` — no file shape |

### What does support file parts

| Component                        | Detail                                                                      |
| -------------------------------- | --------------------------------------------------------------------------- |
| `@kilocode/sdk` v2 `promptAsync` | Accepts `parts: Array<TextPartInput \| FilePartInput \| ...>`               |
| SDK `FilePartInput`              | `{ type: "file", mime: string, url: string, filename?: string }`            |
| New SDK capability               | Can pass file parts using local file paths (e.g. `file:///tmp/.../img.png`) |

## Proposed Approach

Use the **new SDK file-part capability**: download images from R2 to the sandbox filesystem (reuse existing utility), then pass `FilePartInput` parts with `file:///` URLs referencing the local paths. The SDK handles reading the files and forwarding the content to the model.

This is cleaner than the old `--attach` CLI flag approach — images flow as first-class prompt parts through the SDK, not as CLI arguments.

### Flow

```
API request: images: { path: "app-builder/msg-abc", files: ["screenshot.png"] }
    │
    ▼
Orchestrator: downloadImagesToSandbox() → /tmp/attachments/.../screenshot.png
    │
    ▼
Orchestrator: build parts array with FilePartInput
    │  [
    │    { type: "text", text: "user prompt..." },
    │    { type: "file", mime: "image/png", url: "file:///tmp/attachments/.../screenshot.png" }
    │  ]
    │
    ▼
WrapperClient.prompt({ parts }) → HTTP POST /job/prompt
    │
    ▼
Wrapper server: receives parts (text + file)
    │
    ▼
WrapperKiloClient.sendPromptAsync(): forwards parts to SDK
    │
    ▼
v2Client.session.promptAsync({ parts }) → SDK reads local files, sends to model
```

## Implementation Steps

### Step 1: Orchestrator — Download images and build file parts

**File:** `services/cloud-agent-next/src/execution/orchestrator.ts`

In `execute()`, after workspace preparation and before calling `wrapperClient.prompt()`:

1. Check if `plan.images` exists
2. Call `downloadImagesToSandbox(r2Client, bucket, sandbox.session, plan.userId, plan.images)` (need to create R2 client from env vars, same as old cloud-agent)
3. Build a `parts` array:
   - One `{ type: 'text', text: plan.prompt }` part
   - One `{ type: 'file', mime: inferMimeType(filename), url: 'file:///tmp/attachments/...' }` for each downloaded image
4. Pass `parts` (instead of `prompt`) to `wrapperClient.prompt()`

**Dependencies:**

- Need R2 credentials in the orchestrator's environment (same env vars as old cloud-agent: `R2_ATTACHMENTS_READONLY_ACCESS_KEY_ID`, etc.)
- Need a `inferMimeType(filename)` helper (simple extension-based lookup)
- The existing `downloadImagesToSandbox` can be reused as-is

### Step 2: WrapperClient types — Support file parts in `WrapperPromptOptions`

**File:** `services/cloud-agent-next/src/kilo/wrapper-client.ts`

Update `WrapperPromptOptions.parts` type to be a proper union:

```ts
parts?: Array<
  | { type: 'text'; text: string }
  | { type: 'file'; mime: string; url: string; filename?: string }
>;
```

The `prompt()` method already forwards the full options object as JSON — no change needed there.

### Step 3: Wrapper server — Accept file parts in `PromptBody`

**File:** `services/cloud-agent-next/wrapper/src/server.ts`

Update `PromptBody.parts` type to accept both text and file parts:

```ts
parts?: Array<
  | { type: 'text'; text: string }
  | { type: 'file'; mime: string; url: string; filename?: string }
>;
```

The prompt handler passes parts through to `kiloClient.sendPromptAsync()` — no logic change needed, just the type.

### Step 4: Wrapper kilo-api — Forward file parts to SDK

**File:** `services/cloud-agent-next/wrapper/src/kilo-api.ts`

This is the critical fix. Update `sendPromptAsync`:

1. Update the `WrapperKiloClient` type to accept file parts:

   ```ts
   parts?: Array<
     | { type: 'text'; text: string }
     | { type: 'file'; mime: string; url: string; filename?: string }
   >;
   ```

2. Change the parts mapping to preserve file parts instead of forcing everything to text:

   ```ts
   const parts = (
     opts.parts ?? (opts.prompt ? [{ type: 'text' as const, text: opts.prompt }] : [])
   ).map(p => {
     if (p.type === 'file') return p; // pass through as FilePartInput
     return { type: 'text' as const, text: p.text };
   });
   ```

3. The SDK's `promptAsync` already accepts `FilePartInput` in the parts union — no SDK changes needed.

### Step 5: Verify SDK version supports local file paths

**File:** `services/cloud-agent-next/wrapper/package.json`

The wrapper currently uses `@kilocode/sdk: 7.1.17`. If the local file path feature requires a newer version, bump the SDK version. Gastown is already on `7.1.23`.

### Step 6: MIME type inference helper

**File:** `services/cloud-agent-next/src/utils/image-download.ts` (add to existing file)

Add a simple extension-to-MIME lookup:

```ts
const MIME_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.pdf': 'application/pdf',
};

export function inferMimeType(filename: string): string {
  const ext = filename.slice(filename.lastIndexOf('.')).toLowerCase();
  return MIME_TYPES[ext] ?? 'application/octet-stream';
}
```

### Step 7: Follow-up messages with images

**File:** `services/cloud-agent-next/src/router/handlers/session-messaging.ts`

Ensure follow-up `sendMessageV2` also passes `images` through the execution plan so that subsequent user messages can include images (not just the initial prompt). Check that the handler reads `images` from input and includes it in the plan.

### Step 8: Worker-side types cleanup

**File:** `services/cloud-agent-next/src/kilo/types.ts`

The worker-side `FilePartInput` (`{ type: 'file'; data: string; mimeType: string }`) is misaligned with the SDK's `FilePartInput` (`{ type: 'file'; mime: string; url: string }`). If still used by the older `KiloClient` (non-wrapper path), leave it. Otherwise, align or remove.

## Files Changed Summary

| File                                       | Change                                                     |
| ------------------------------------------ | ---------------------------------------------------------- |
| `src/execution/orchestrator.ts`            | Wire up image download + file parts in `execute()`         |
| `src/kilo/wrapper-client.ts`               | Update `WrapperPromptOptions.parts` type                   |
| `src/utils/image-download.ts`              | Add `inferMimeType()` helper                               |
| `wrapper/src/server.ts`                    | Update `PromptBody.parts` type to accept file parts        |
| `wrapper/src/kilo-api.ts`                  | Fix part mapping to preserve file parts; update types      |
| `wrapper/package.json`                     | Bump `@kilocode/sdk` if needed for local file path support |
| `src/router/handlers/session-messaging.ts` | Verify images flow through for follow-up messages          |
| `src/kilo/types.ts`                        | Align or remove stale `FilePartInput` (optional cleanup)   |

## Risks / Open Questions

1. **SDK version requirement** — Need to confirm which SDK version added local file path support for `FilePartInput.url`. The wrapper is on 7.1.17; gastown is on 7.1.23. May need to test both.

2. **R2 credentials in orchestrator context** — The old cloud-agent reads R2 credentials from env vars. Need to verify these are available in the cloud-agent-next Worker environment (or add them to wrangler config).

3. **Large images** — The wrapper communicates with the WrapperClient via curl/JSON inside the container. With file parts using `file:///` URLs, the actual file data is read by the SDK at prompt time, not serialized over the wrapper HTTP API. This is a significant advantage — no base64 bloat in the HTTP body.

4. **Image ordering** — The `images.files` array is ordered. File parts should be appended to the parts array in the same order, after the text prompt part.

5. **Error handling** — If image download fails, the old cloud-agent throws immediately. The same behavior should be preserved — fail the execution rather than silently dropping images.

6. **`buildAttachArgs()` removal** — This utility is no longer needed since we're using SDK file parts instead of CLI `--attach` flags. Can be removed or left as dead code.
