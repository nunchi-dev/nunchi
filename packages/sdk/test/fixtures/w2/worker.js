// Module worker for the W2 browser tests: runs the requested collectors in a worker context.
import * as sdk from '/dist/index.js';

const available = [...(sdk.renderCollectors ?? []), ...(sdk.mediaCollectors ?? [])];

self.addEventListener('message', async (event) => {
  const ids = event.data.ids;
  const report = await sdk.runCollectors(
    available.filter((collector) => ids.includes(collector.id)),
    { env: sdk.currentEnvironment(), context: 'worker', consentTier: 'T1' },
  );
  self.postMessage(JSON.parse(JSON.stringify(report)));
});
