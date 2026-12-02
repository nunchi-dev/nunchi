# Third-party licenses for the adapters

The service fingerprint adapters port algorithms and data from the libraries they reproduce, and
the golden-vector reference collector mirrors their measurement procedures. The original
copyright and license notices follow.

## FingerprintJS 5.3.0

Used in `analysis/src/nunchi_analysis/adapters/fingerprintjs.py`, `fpjs_engine.py`,
`data/fingerprintjs_5_3_0_filters.json` and `analysis/tests/adapters/golden/collect.js`.

```text
MIT License

Copyright (c) 2025 FingerprintJS, Inc

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## ThumbmarkJS 1.13.0

Used in `analysis/src/nunchi_analysis/adapters/thumbmark.py` and
`analysis/tests/adapters/golden/collect.js`.

```text
MIT License

Copyright (c) 2024 Ilkka

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## ClientJS 0.2.1 and its bundled code

Used in `analysis/src/nunchi_analysis/adapters/clientjs.py`, `hashing.py` and
`analysis/tests/adapters/golden/collect.js`.

- ClientJS (https://github.com/jackspirou/clientjs) and `fontdetect.js` by Lalit Patel are licensed
  under the Apache License, Version 2.0, the license of this repository ([LICENSE](../../LICENSE)).
- `murmurhash-js` (https://github.com/garycourt/murmurhash-js), by Gary Court, and UAParser.js 0.7
  (https://github.com/faisalman/ua-parser-js), Copyright 2012-2021 Faisal Salman, are licensed
  under the MIT License, whose terms are those reproduced above with their respective copyright
  holders.
