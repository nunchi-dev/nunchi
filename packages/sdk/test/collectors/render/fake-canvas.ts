/**
 * A canvas fake with a tiny rasterizer for opaque `fillRect` in `rgb(r, g, b)`, enough to check
 * the known-answer logic and the blob plumbing. Other drawing calls and canvas resizes are
 * recorded in the canvas's `calls` and otherwise ignored.
 */
export class FakeContext2D {
  fillStyle: unknown = '#000';
  font = '10px sans-serif';
  readonly pixels: Uint8ClampedArray;

  constructor(
    readonly width: number,
    readonly height: number,
    readonly ignoredFonts: readonly string[],
    readonly calls: string[],
  ) {
    this.pixels = new Uint8ClampedArray(width * height * 4);
  }

  /** Wraps the fake so that unknown drawing calls are recorded and rejected fonts are ignored. */
  static create(
    width: number,
    height: number,
    ignoredFonts: readonly string[],
    calls: string[],
  ): FakeContext2D {
    return new Proxy(new FakeContext2D(width, height, ignoredFonts, calls), {
      get(target, key, receiver) {
        if (key in target) return Reflect.get(target, key, receiver);
        return (...args: unknown[]) => {
          target.calls.push(`${String(key)}(${args.length})`);
          return key.toString().startsWith('create')
            ? { addColorStop: () => undefined }
            : undefined;
        };
      },
      set(target, key, value) {
        if (key === 'font' && target.ignoredFonts.some((font) => String(value).includes(font))) {
          return true;
        }
        return Reflect.set(target, key, value);
      },
    });
  }

  fillRect(x: number, y: number, width: number, height: number): void {
    const match = /^rgb\((\d+), (\d+), (\d+)\)$/.exec(String(this.fillStyle));
    if (!match) return;
    const [r, g, b] = match.slice(1).map(Number);
    for (let row = y; row < Math.min(y + height, this.height); row++) {
      for (let col = x; col < Math.min(x + width, this.width); col++) {
        this.pixels.set([r ?? 0, g ?? 0, b ?? 0, 255], (row * this.width + col) * 4);
      }
    }
  }

  getImageData(_x: number, _y: number, width: number, height: number) {
    return { data: this.pixels.slice(0, width * height * 4) };
  }

  isPointInPath(): boolean {
    return false;
  }

  measureText(text: string) {
    return { width: text.length * 8, actualBoundingBoxAscent: 12, actualBoundingBoxDescent: 3 };
  }
}

export interface FakeCanvasOptions {
  /** `toDataURL` returns different bytes on every call, like per-call canvas noise. */
  readonly noisyEncoding?: boolean;
}

export class FakeCanvas {
  #width = 300;
  #height = 150;
  #encodings = 0;
  readonly calls: string[] = [];
  context: FakeContext2D | null = null;

  constructor(
    private readonly ignoredFonts: readonly string[] = [],
    private readonly options: FakeCanvasOptions = {},
  ) {}

  get width(): number {
    return this.#width;
  }
  set width(value: number) {
    this.#width = value;
  }
  get height(): number {
    return this.#height;
  }
  /** Code sets the width first, so a resize is recorded once the height is set. */
  set height(value: number) {
    this.#height = value;
    this.calls.push(`size(${this.#width}x${value})`);
  }

  getContext(kind: string): FakeContext2D | null {
    if (kind !== '2d') return null;
    this.context ??= FakeContext2D.create(this.#width, this.#height, this.ignoredFonts, this.calls);
    return this.context;
  }

  toDataURL(): string {
    // PNG signature followed by the canvas size, so different scenes give different bytes.
    const bytes = [
      0x89,
      0x50,
      0x4e,
      0x47,
      0x0d,
      0x0a,
      0x1a,
      0x0a,
      this.#width & 0xff,
      this.#height,
    ];
    if (this.options.noisyEncoding) bytes.push(this.#encodings++ & 0xff);
    return `data:image/png;base64,${btoa(String.fromCharCode(...bytes))}`;
  }
}

export function fakeDocument(
  ignoredFonts: readonly string[] = [],
  options: FakeCanvasOptions = {},
) {
  const canvases: FakeCanvas[] = [];
  return {
    canvases,
    document: {
      createElement(tag: string) {
        if (tag !== 'canvas') throw new Error(`unexpected element ${tag}`);
        const canvas = new FakeCanvas(ignoredFonts, options);
        canvases.push(canvas);
        return canvas;
      },
    },
  };
}
