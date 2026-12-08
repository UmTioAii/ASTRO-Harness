/**
 * Projection of attachments into the prompt (ADR-0026, #392): text and directory enter the
 * `content` with a delimited header; an image does not (it goes in `images[]`).
 */
import type { Attachment, AttachmentMeta, LoadedAttachment } from "./model";

/** Rótulo do tamanho: imagem usa decoded bytes (ADR-0026); demais usam o payload. */
export function attachmentSizeLabel(attachment: Pick<Attachment, "kind" | "sizeBytes">): string {
  return attachment.kind === "image"
    ? `${attachment.sizeBytes} decoded bytes`
    : `${attachment.sizeBytes} bytes`;
}

/** Header of the block of a text/directory attachment. */
export function attachmentHeader(attachment: LoadedAttachment): string {
  if (attachment.kind === "directory") return `[attachment: ${attachment.name}/]`;
  if (attachment.kind === "image") return `[image: ${attachment.name}, ${attachment.sizeBytes} bytes]`;
  const range =
    attachment.range === undefined ? "" : ` (lines ${attachment.range.start}-${attachment.range.end})`;
  return `[attachment: ${attachment.name}${range}]`;
}

/** Joins the prompt + attachment blocks (text/directory); an image is ignored. */
export function materializePrompt(prompt: string, attachments: readonly LoadedAttachment[]): string {
  const blocks = attachments
    .filter((attachment) => attachment.kind !== "image")
    .map((attachment) => `${attachmentHeader(attachment)}\n${attachment.data}`);
  if (blocks.length === 0) return prompt;
  return prompt === "" ? blocks.join("\n\n") : `${prompt}\n\n${blocks.join("\n\n")}`;
}

/** Persistable metadata: only the ADR fields, without `path` or payload. */
export function toMeta(attachment: LoadedAttachment): AttachmentMeta {
  const { kind, name, sizeBytes, mediaType, range, ref, hash } = attachment;
  return {
    kind,
    name,
    sizeBytes,
    mediaType,
    ...(range === undefined ? {} : { range }),
    ...(ref === undefined ? {} : { ref }),
    ...(hash === undefined ? {} : { hash }),
  };
}
