# Security policy

## Reporting a vulnerability

Report vulnerabilities privately through GitHub: open the repository's **Security** tab and choose **Report a vulnerability**. Do not open a public issue, pull request or discussion for a suspected vulnerability.

Include the affected package and version, what an attacker can do, and the smallest reproduction you have. Never include real payment credentials, customer data or production secrets in a report; use the in-memory fakes from each package's `/testing` entry point.

Reports that are especially useful here include:

- A payment, refund or reversal that can execute twice, or not at all, after a crash, retry or race.
- Data from one tenant that is readable or writable from another.
- A webhook delivery accepted without a valid signature, or outside its time window.
- An error, log or trace that exposes a secret, token or provider response body.
- An input that bypasses a size, count, depth or time limit.

## Supported versions

The packages are pre-1.0. Fixes land on `main` and in the latest published `0.x` release only.
