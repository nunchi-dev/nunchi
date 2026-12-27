/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly NUNCHI_REPORT_API_BASE?: string;
  readonly NUNCHI_REPORT_SNAPSHOT_URL?: string;
  readonly NUNCHI_REPORT_SOURCE_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
