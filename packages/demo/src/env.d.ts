/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly NUNCHI_DEMO_PUBLIC_ORIGIN?: string;
  readonly NUNCHI_DEMO_API_BASE?: string;
  readonly NUNCHI_DEMO_SOURCE_URL?: string;
  readonly NUNCHI_DEMO_SAMPLE_PERSONA?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
