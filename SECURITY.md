# Security Policy

## Supported versions

Nunchi is pre-alpha. Until the first release, only the `main` branch receives fixes.

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub's private vulnerability reporting
(**Security → Report a vulnerability** on the repository). Do not open public issues, discussions
or pull requests for security problems.

Please include:

- the affected component (`sdk`, `server`, `analysis`, `css-probes`, …) and version or commit;
- reproduction steps or a proof of concept;
- the impact you expect.

We aim to acknowledge reports within three business days and to agree on a coordinated disclosure
timeline with you.

## Scope notes

- Evidence bundles can contain personal data (IP addresses, behavioural event streams). Bugs that
  expose bundles beyond the configured access controls or retention are in scope.
- Server-side capture components parse untrusted network input (TCP, TLS, HTTP/2, QUIC, DNS, STUN).
  Parser crashes, memory-exhaustion and request-smuggling issues are in scope.
- A report that a fingerprinting signal "works" is not a vulnerability in Nunchi. Weaknesses in a
  detection rule (for example a reliable bypass) are welcome as regular issues once you have
  confirmed they do not expose user data.
