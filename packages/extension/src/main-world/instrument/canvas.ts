/**
 * Canvas and WebGL readbacks: `toDataURL`, `toBlob`, `convertToBlob`, `getImageData` and
 * `readPixels`, with what the detector needs to judge them: canvas size, read region, requested
 * format, whether text was drawn and whether the canvas is attached to the document.
 */

import type { CanvasContextType, CanvasReadbackData } from '../../core/events.ts';
import { arg, bare, getterOf, hookMethod, protoOf, type Win } from '../hooks.ts';
import { P } from '../pristine.ts';
import type { Recorder } from '../recorder.ts';
import { lowerOf, SafeWeakMap, sliceOf } from '../safe.ts';

interface CanvasInfo {
  id: number;
  context: CanvasContextType;
  text: boolean;
}

export function instrumentCanvas(win: Win, rec: Recorder): void {
  const canvasProto = protoOf(win, 'HTMLCanvasElement');
  const offscreenProto = protoOf(win, 'OffscreenCanvas');
  // Indexed loops: child frames are instrumented while page scripts run (see safe.ts).
  const contextNames = ['CanvasRenderingContext2D', 'OffscreenCanvasRenderingContext2D'];
  const glNames = ['WebGLRenderingContext', 'WebGL2RenderingContext'];

  const canvasWidth = getterOf(canvasProto, 'width');
  const canvasHeight = getterOf(canvasProto, 'height');
  const offscreenWidth = getterOf(offscreenProto, 'width');
  const offscreenHeight = getterOf(offscreenProto, 'height');
  const isConnected = getterOf(protoOf(win, 'Node'), 'isConnected');

  const infos = new SafeWeakMap<object, CanvasInfo>();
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
    // Told by whose getter reads it, not by its prototype, which the page can change.
    const own = canvasWidth(canvas);
    const offscreen = typeof own !== 'number';
    const width = offscreen ? offscreenWidth(canvas) : own;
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

  const canvases: [string, object | undefined][] = [
    ['HTMLCanvasElement', canvasProto],
    ['OffscreenCanvas', offscreenProto],
  ];
  for (let i = 0; i < canvases.length; i++) {
    const name = (canvases[i] as [string, object | undefined])[0];
    const proto = (canvases[i] as [string, object | undefined])[1];
    hookMethod(proto, 'getContext', (self, args, result) => {
      if (result && typeof self === 'object' && self !== null) {
        infoOf(self).context = contextType(arg(args, 0));
      }
    });
    if (name === 'HTMLCanvasElement') {
      hookMethod(proto, 'toDataURL', (self, args, _result, threw) => {
        if (!threw)
          readback(self, `${name}.toDataURL`, 'toDataURL', { mime: mimeOf(arg(args, 0)) });
      });
      hookMethod(proto, 'toBlob', (self, args, _result, threw) => {
        if (!threw) readback(self, `${name}.toBlob`, 'toBlob', { mime: mimeOf(arg(args, 1)) });
      });
    } else {
      hookMethod(proto, 'convertToBlob', (self, args, _result, threw) => {
        if (threw) return;
        const options = arg(args, 0);
        const type =
          typeof options === 'object' && options !== null
            ? (options as { type?: unknown }).type
            : undefined;
        readback(self, `${name}.convertToBlob`, 'convertToBlob', { mime: mimeOf(type) });
      });
    }
  }

  const textMethods = ['fillText', 'strokeText'];
  for (let i = 0; i < contextNames.length; i++) {
    const name = contextNames[i] as string;
    const proto = protoOf(win, name);
    const canvasOf = getterOf(proto, 'canvas');
    for (let j = 0; j < textMethods.length; j++) {
      hookMethod(proto, textMethods[j] as string, (self) => {
        const canvas = canvasOf(self);
        if (typeof canvas === 'object' && canvas !== null) infoOf(canvas).text = true;
      });
    }
    hookMethod(proto, 'getImageData', (self, args, _result, threw) => {
      if (threw) return;
      readback(
        canvasOf(self),
        `${name}.getImageData`,
        'getImageData',
        region(arg(args, 2), arg(args, 3)),
      );
    });
  }

  for (let i = 0; i < glNames.length; i++) {
    const name = glNames[i] as string;
    const proto = protoOf(win, name);
    const canvasOf = getterOf(proto, 'canvas');
    hookMethod(proto, 'readPixels', (self, args, _result, threw) => {
      if (threw) return;
      readback(
        canvasOf(self),
        `${name}.readPixels`,
        'readPixels',
        region(arg(args, 2), arg(args, 3)),
      );
    });
  }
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
  return typeof value === 'string' && value !== '' ? sliceOf(lowerOf(value), 0, 64) : 'image/png';
}

function region(width: unknown, height: unknown): Partial<CanvasReadbackData> {
  const result: Partial<CanvasReadbackData> = bare({});
  if (typeof width === 'number' && P.isFinite(width)) result.regionWidth = P.abs(width);
  if (typeof height === 'number' && P.isFinite(height)) result.regionHeight = P.abs(height);
  return result;
}
