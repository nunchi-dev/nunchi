// Fetches one URL with a Playwright browser and saves the response body and the browser version.
// Used by capture.sh inside mcr.microsoft.com/playwright; the key log comes from SSLKEYLOGFILE
// (Firefox/NSS) or --ssl-key-log-file (Chromium).
const fs = require('node:fs');
const { chromium, firefox } = require('playwright');

(async () => {
  const [name, url] = process.argv.slice(2);
  const options = name === 'chromium' ? { args: [`--ssl-key-log-file=/out/${name}.keys`] } : {};
  const browser = await { chromium, firefox }[name].launch(options);
  const page = await browser.newPage();
  const response = await page.goto(url);
  fs.writeFileSync(`/out/${name}.json`, await response.text());
  fs.writeFileSync(`/out/${name}.client`, `${name} ${browser.version()} (playwright 1.65.2)\n`);
  await browser.close();
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
