/**
 * Canvas and WebGL readbacks: `toDataURL`, `toBlob`, `convertToBlob`, `getImageData` and
 * `readPixels`, with what the detector needs to judge them: canvas size, read region, requested
 * format, whether text was drawn and whether the canvas is attached to the document.
 */

import type { CanvasContextType, CanvasReadbackData } from '../../core/events.ts';
import { getterOf, hookMethod, isInstance, protoOf, type Win } from '../hooks.ts';
import { P } from '../pristine.ts';
import type { Recorder } from '../recorder.ts';

interface CanvasInfo {
  id: number;
  context: CanvasContextType;
  text: boolean;
}

export function instrumentCanvas(win: Win, rec: Recorder): void {
  const canvasProto = protoOf(win, 'HTMLCanvasElement');
  const offscreenProto = protoOf(win, 'OffscreenCanvas');
  const contextProtos = [
    ['CanvasRenderingContext2D', protoOf(win, 'CanvasRenderingContext2D')],
    ['OffscreenCanvasRenderingContext2D', protoOf(win, 'OffscreenCanvasRenderingContext2D')],
  ] as const;
  const glProtos = [
    ['WebGLRenderingContext', protoOf(win, 'WebGLRenderingContext')],
    ['WebGL2RenderingContext', protoOf(win, 'WebGL2RenderingContext')],
  ] as const;

  const canvasWidth = getterOf(canvasProto, 'width');
  const canvasHeight = getterOf(canvasProto, 'height');
  const offscreenWidth = getterOf(offscreenProto, 'width');
  const offscreenHeight = getterOf(offscreenProto, 'height');
  const isConnected = getterOf(protoOf(win, 'Node'), 'isConnected');
  const canvasOf2d = contextProtos.map(([, proto]) => getterOf(proto, 'canvas'));
  const canvasOfGl = glProtos.map(([, proto]) => getterOf(proto, 'canvas'));

  const infos = new P.WeakMap<object, CanvasInfo>();
  const infoOf = (canvas: object): CanvasInfo => {
    let info = infos.get(canvas);
    if (!info) {
      info = { id: rec.nextId(), context: 'none', text: false };
      infos.set(canvas, info);
    }
    return info;
  };

  const readback = (
    canvas: unknown,
    api: string,
    method: CanvasReadbackData['method'],
    extra: Partial<CanvasReadbackData>,
  ) => {
    if (typeof canvas !== 'object' || canvas === null) return;
    const info = infoOf(canvas);
    const offscreen = isInstance(canvas, offscreenProto);
    const width = offscreen ? offscreenWidth(canvas) : canvasWidth(canvas);
    const height = offscreen ? offscreenHeight(canvas) : canvasHeight(canvas);
    const data: CanvasReadbackData = {
      canvas: info.id,
      method,
      context: info.context,
      width: typeof width === 'number' ? width : 0,
      height: typeof height === 'number' ? height : 0,
      text: info.text,
      connected: offscreen ? false : isConnected(canvas) === true,
      offscreen,
      ...extra,
    };
    rec.record('canvas.readback', api, { ...data }, { fingerprinting: true });
  };

  for (const [name, proto] of [
    ['HTMLCanvasElement', canvasProto],
    ['OffscreenCanvas', offscreenProto],
  ] as const) {
    hookMethod(proto, 'getContext', (self, args, result) => {
      if (result && typeof self === 'object' && self !== null) {
        infoOf(self).context = contextType(args[0]);
      }
    });
    if (name === 'HTMLCanvasElement') {
      hookMethod(proto, 'toDataURL', (self, args, _result, threw) => {
        if (!threw) readback(self, `${name}.toDataURL`, 'toDataURL', { mime: mimeOf(args[0]) });
      });
      hookMethod(proto, 'toBlob', (self, args, _result, threw) => {
        if (!threw) readback(self, `${name}.toBlob`, 'toBlob', { mime: mimeOf(args[1]) });
      });
    } else {
      hookMethod(proto, 'convertToBlob', (self, args, _result, threw) => {
        if (threw) return;
        const options = args[0];
        const type =
          typeof options === 'object' && options !== null
            ? (options as { type?: unknown }).type
            : undefined;
        readback(self, `${name}.convertToBlob`, 'convertToBlob', { mime: mimeOf(type) });
      });
    }
  }

  contextProtos.forEach(([name, proto], i) => {
    const canvasOf = canvasOf2d[i] ?? (() => undefined);
    for (const method of ['fillText', 'strokeText']) {
      hookMethod(proto, method, (self) => {
        const canvas = canvasOf(self);
        if (typeof canvas === 'object' && canvas !== null) infoOf(canvas).text = true;
      });
    }
    hookMethod(proto, 'getImageData', (self, args, _result, threw) => {
      if (threw) return;
      readback(canvasOf(self), `${name}.getImageData`, 'getImageData', region(args[2], args[3]));
    });
  });

  glProtos.forEach(([name, proto], i) => {
    const canvasOf = canvasOfGl[i] ?? (() => undefined);
    hookMethod(proto, 'readPixels', (self, args, _result, threw) => {
      if (threw) return;
      readback(canvasOf(self), `${name}.readPixels`, 'readPixels', region(args[2], args[3]));
    });
  });
}

function contextType(value: unknown): CanvasContextType {
  switch (value) {
    case '2d':
      return '2d';
    case 'webgl':
    case 'experimental-webgl':
      return 'webgl';
    case 'webgl2':
      return 'webgl2';
    case 'bitmaprenderer':
      return 'bitmaprenderer';
    case 'webgpu':
      return 'webgpu';
    default:
      return 'none';
  }
}

function mimeOf(value: unknown): string {
  return typeof value === 'string' && value !== '' ? value.toLowerCase().slice(0, 64) : 'image/png';
}

function region(width: unknown, height: unknown): Partial<CanvasReadbackData> {
  const result: Partial<CanvasReadbackData> = {};
  if (typeof width === 'number' && Number.isFinite(width)) result.regionWidth = Math.abs(width);
  if (typeof height === 'number' && Number.isFinite(height)) result.regionHeight = Math.abs(height);
  return result;
}
