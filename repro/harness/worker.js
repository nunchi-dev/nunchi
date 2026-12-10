// Dedicated module worker for the repro harness: runs the SDK collectors in the worker context.

self.onmessage = async (event) => {
  const { consentTier, sdkUrl, collectorsUrl } = event.data;
  try {
    const sdk = await import(sdkUrl);
    const { runCollectors } = await import(collectorsUrl);
    self.postMessage(await runCollectors(sdk, 'worker', consentTier));
  } catch (error) {
    self.postMessage({ error: String(error?.stack ?? error) });
  }
};
