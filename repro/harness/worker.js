// Dedicated module worker for the repro harness: runs the SDK collectors in the worker context.

self.onmessage = async (event) => {
  const { consentTier, sdkUrl, blobsUrl } = event.data;
  try {
    const sdk = await import(sdkUrl);
    const { payloadBlobs } = await import(blobsUrl);
    const startedAt = new Date().toISOString();
    const report = await sdk.runCollectors(sdk.collectors, {
      env: sdk.currentEnvironment(),
      context: 'worker',
      consentTier,
    });
    self.postMessage({
      ctx: 'worker',
      registryVersion: sdk.REGISTRY_VERSION,
      startedAt,
      finishedAt: new Date().toISOString(),
      signals: report.results,
      skipped: report.skipped,
      blobs: payloadBlobs(report),
    });
  } catch (error) {
    self.postMessage({ error: String(error?.stack ?? error) });
  }
};
