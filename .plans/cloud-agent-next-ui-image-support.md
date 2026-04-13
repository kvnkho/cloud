# Cloud Agent Next UI — Image Attachment Support

## Goal

Add image attachment support to the cloud-agent-next chat UI, reusing the existing
App Builder infrastructure (`useImageUpload` hook, `ImagePreviewStrip` component,
R2 presigned URL generation, shared constants).

## Existing infrastructure (shared with App Builder)

| Component                 | Path                                           | Reusable?                                                       |
| ------------------------- | ---------------------------------------------- | --------------------------------------------------------------- |
| `useImageUpload` hook     | `hooks/useImageUpload.ts`                      | Yes — but hardcoded to `appBuilder.getImageUploadUrl` tRPC path |
| `ImagePreviewStrip`       | `components/app-builder/ImagePreviewStrip.tsx` | Yes — pure presentational, no app-builder logic                 |
| `generateImageUploadUrl`  | `lib/r2/cloud-agent-attachments.ts`            | Yes — needs `Service` type expanded                             |
| `Images` type/schema      | `lib/images-schema.ts`                         | Already shared                                                  |
| Image constants           | `lib/cloud-agent/constants.ts`                 | Already shared (MIME types, size limits, expiry)                |
| `getImageUploadUrlSchema` | `routers/app-builder/schemas.ts`               | Reuse schema as-is                                              |

## Changes

### 1. Move `ImagePreviewStrip` to shared location

**Move** `components/app-builder/ImagePreviewStrip.tsx` → `components/shared/ImagePreviewStrip.tsx`

Update the import in `components/app-builder/PromptInput.tsx` to the new path.
This component is pure presentational (renders thumbnails with progress/error states).

### 2. Generalize `useImageUpload` hook

The hook currently hardcodes `trpc.appBuilder.getImageUploadUrl` and
`trpc.organizations.appBuilder.getImageUploadUrl`. Instead of adding a second
pair of tRPC paths, make the mutations injectable:

Add an option to `UseImageUploadOptions`:

```ts
uploadMutations?: {
  personal: UseMutateAsyncFunction<...>;
  organization: UseMutateAsyncFunction<...>;
};
```

When provided, use these instead of the default app-builder mutations. The
default behavior (app-builder paths) stays unchanged for backward compat.

### 3. Expand R2 `Service` type

**File:** `lib/r2/cloud-agent-attachments.ts`

```ts
type Service = 'app-builder' | 'cloud-agent';
```

R2 key format stays the same: `{userId}/{service}/{messageUuid}/{imageId}.{ext}`.
The cloud-agent-next worker reads `images.path` as `cloud-agent/{messageUuid}`,
which maps to `{userId}/cloud-agent/{messageUuid}/{filename}` in R2.

### 4. Add `getImageUploadUrl` to cloud-agent-next tRPC schemas

**File:** `routers/cloud-agent-next-schemas.ts`

Reuse the existing `getImageUploadUrlSchema` from `app-builder/schemas.ts` — it's
generic (messageUuid, imageId, contentType, contentLength). Import and re-export.

### 5. Add `getImageUploadUrl` endpoints to routers

**File:** `routers/cloud-agent-next-router.ts`

```ts
getImageUploadUrl: baseProcedure
  .input(getImageUploadUrlSchema)
  .mutation(async ({ ctx, input }) => {
    return generateImageUploadUrl({
      service: 'cloud-agent',
      userId: ctx.user.id,
      ...input,
    });
  }),
```

**File:** `routers/organizations/organization-cloud-agent-next-router.ts`

Same endpoint with `organizationMemberMutationProcedure` and extended schema.

### 6. Add `images` to tRPC send/prepare schemas

**File:** `routers/cloud-agent-next-schemas.ts`

- `baseSendMessageNextSchema`: add `images: imagesSchema`
- `basePrepareSessionNextSchema`: add `images: imagesSchema`

### 7. Update `ChatInput` to support image attachments

**File:** `components/cloud-agent-next/ChatInput.tsx`

- Add `useImageUpload` hook integration
- Add hidden `<input type="file">` + paperclip button in toolbar
- Add `ImagePreviewStrip` above or below the textarea
- Add drag-and-drop handlers on the input container
- Add paste handler for clipboard images
- Change `onSend` signature: `(message: string, images?: Images) => void`
- Disable send while uploads are in progress (`hasUploadingImages`)
- Clear images on send via `clearImages()`

### 8. Update `CloudChatPage` → `CloudAgentProvider` send flow

**File:** `components/cloud-agent-next/CloudChatPage.tsx`

Update `handleSendMessage` to accept and forward `Images`.

**File:** `components/cloud-agent-next/CloudAgentProvider.tsx`

Update `api.send` to accept `images` and pass it in the tRPC `sendMessage.mutate()` call.

## Files changed summary

| File                                                            | Change                                        |
| --------------------------------------------------------------- | --------------------------------------------- |
| `components/shared/ImagePreviewStrip.tsx`                       | Move from `app-builder/`                      |
| `components/app-builder/PromptInput.tsx`                        | Update import path                            |
| `hooks/useImageUpload.ts`                                       | Accept injectable upload mutations            |
| `lib/r2/cloud-agent-attachments.ts`                             | Expand `Service` type                         |
| `routers/cloud-agent-next-schemas.ts`                           | Add `images` to schemas, export upload schema |
| `routers/cloud-agent-next-router.ts`                            | Add `getImageUploadUrl` endpoint              |
| `routers/organizations/organization-cloud-agent-next-router.ts` | Add `getImageUploadUrl` endpoint              |
| `components/cloud-agent-next/ChatInput.tsx`                     | Image upload UI integration                   |
| `components/cloud-agent-next/CloudChatPage.tsx`                 | Pass images through                           |
| `components/cloud-agent-next/CloudAgentProvider.tsx`            | Forward images in tRPC call                   |
