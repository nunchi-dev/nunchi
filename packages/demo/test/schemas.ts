import { readFileSync } from 'node:fs';
import Ajv2020Module from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';

// JSON Schema validators for contract tests: the shared collect payload schema from schemas/ and
// this package's copy of the visitor-report schema, identical to the one the contract pull request
// adds to schemas/ (the copy goes once that is on main).

type Interop<T> = T & { readonly default?: T };
const Ajv2020 = (Ajv2020Module as Interop<typeof Ajv2020Module>).default ?? Ajv2020Module;
const addFormats =
  (addFormatsModule as Interop<typeof addFormatsModule>).default ?? addFormatsModule;

const load = (url: URL): object => JSON.parse(readFileSync(url, 'utf8')) as object;

const ajv = new Ajv2020({ allErrors: true, strict: true, allowUnionTypes: true });
addFormats(ajv);

export const validateCollectPayload = ajv.compile(
  load(new URL('../../../schemas/collect-payload.schema.json', import.meta.url)),
);

export const validateVisitorReport = ajv.compile(
  load(new URL('../src/data/visitor-report.schema.json', import.meta.url)),
);

export const validateRevisitResult = ajv.compile({
  $ref: 'urn:nunchi:schema:visitor-report:1#/$defs/revisitResult',
});

export function errorsOf(validate: { readonly errors?: unknown }): string {
  return JSON.stringify(validate.errors, null, 2);
}
