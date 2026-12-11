# Contributing

Issues and pull requests are welcome in English, Spanish, or Russian. Open one
pull request per task.

Before opening a pull request, run the project checks.

```sh
npm ci && npm run lint && npm run typecheck && npm run build && npm test
```

Keep real API keys, NIFs, and customer data out of issues, pull requests, and
fixtures. Use only anonymized fixtures prepared with
[`scripts/anonymize-fixture.mjs`](scripts/anonymize-fixture.mjs).
