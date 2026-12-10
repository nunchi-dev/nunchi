import { CARD_HEIGHT, CARD_WIDTH } from './card.js';

// Browser-only helpers: turn the card SVG into a PNG and hand it to the system share sheet, or
// download it. Everything happens locally; nothing is uploaded.

export async function svgToPng(
  svg: string,
  width = CARD_WIDTH,
  height = CARD_HEIGHT,
): Promise<Blob> {
  const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
  try {
    const image = new Image(width, height);
    image.decoding = 'async';
    image.src = url;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('2D canvas unavailable');
    context.drawImage(image, 0, 0, width, height);
    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(
        (blob) => (blob ? resolve(blob) : reject(new Error('PNG encoding failed'))),
        'image/png',
      ),
    );
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function download(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export interface ShareInput {
  readonly title: string;
  readonly text: string;
  readonly url: string;
  readonly image?: Blob;
  readonly filename?: string;
}

export function canShare(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.share === 'function';
}

/** Uses the system share sheet, with the image when the browser accepts files. */
export async function share(input: ShareInput): Promise<'shared' | 'cancelled'> {
  const files =
    input.image && input.filename
      ? [new File([input.image], input.filename, { type: input.image.type })]
      : [];
  const data: ShareData = { title: input.title, text: input.text, url: input.url };
  const withFiles: ShareData = { ...data, files };
  const payload = files.length > 0 && navigator.canShare?.(withFiles) ? withFiles : data;
  try {
    await navigator.share(payload);
    return 'shared';
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') return 'cancelled';
    throw error;
  }
}
