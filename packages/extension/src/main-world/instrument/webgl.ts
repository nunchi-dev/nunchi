/**
 * GPU parameter reads: unmasked vendor and renderer strings, the debug-renderer extension,
 * extension and shader-precision enumeration, and WebGPU adapter information. `getParameter` is
 * hot in WebGL applications, so the wrapper only records the two unmasked parameters.
 */

import { arg, hookAccessor, hookMethod, protoOf, type Win } from '../hooks.ts';
import type { Recorder } from '../recorder.ts';

const UNMASKED_VENDOR_WEBGL = 0x9245;
const UNMASKED_RENDERER_WEBGL = 0x9246;

export function instrumentWebgl(win: Win, rec: Recorder): void {
  // Indexed loops: child frames are instrumented while page scripts run (see safe.ts).
  const contexts: [string, string][] = [
    ['WebGLRenderingContext', 'webgl'],
    ['WebGL2RenderingContext', 'webgl2'],
  ];
  for (let i = 0; i < contexts.length; i++) {
    const name = (contexts[i] as [string, string])[0];
    const context = (contexts[i] as [string, string])[1];
    const proto = protoOf(win, name);
    hookMethod(proto, 'getParameter', (_self, args, _result, threw) => {
      const pname = arg(args, 0);
      if (threw || (pname !== UNMASKED_VENDOR_WEBGL && pname !== UNMASKED_RENDERER_WEBGL)) return;
      rec.record(
        'webgl.param',
        `${name}.getParameter`,
        {
          param:
            pname === UNMASKED_VENDOR_WEBGL ? 'UNMASKED_VENDOR_WEBGL' : 'UNMASKED_RENDERER_WEBGL',
          context,
        },
        { fingerprinting: true },
      );
    });
    hookMethod(proto, 'getExtension', (_self, args) => {
      if (arg(args, 0) !== 'WEBGL_debug_renderer_info') return;
      rec.record(
        'webgl.extension',
        `${name}.getExtension`,
        { name: 'WEBGL_debug_renderer_info', context },
        { fingerprinting: true },
      );
    });
    const enumerations = ['getSupportedExtensions', 'getShaderPrecisionFormat'];
    for (let j = 0; j < enumerations.length; j++) {
      const method = enumerations[j] as string;
      hookMethod(proto, method, () => {
        rec.record('webgl.enumerate', `${name}.${method}`, { context });
      });
    }
  }

  const adapterProto = protoOf(win, 'GPUAdapter');
  hookAccessor(adapterProto, 'info', {
    get: () => rec.record('webgpu.adapter-info', 'GPUAdapter.info', {}, { fingerprinting: true }),
  });
  hookMethod(adapterProto, 'requestAdapterInfo', () => {
    rec.record(
      'webgpu.adapter-info',
      'GPUAdapter.requestAdapterInfo',
      {},
      { fingerprinting: true },
    );
  });
}
