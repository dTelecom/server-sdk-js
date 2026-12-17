# Developing the server SDK

Use Node.js 24 and npm 11 for local development. The published SDK still supports Node.js 20.18.0 and newer. CI installs the packed SDK in clean consumer projects on Node 20.18, 22, 24 and 26.

Run these commands from the repository root.

```sh
npm ci
npm run lint
npm run format:check
npm test
npm run build-docs
```

The test command type-checks and compiles the source and tests into `.test-build/` using the SDK's CommonJS module format. Node's test runner executes the compiled tests with coverage. The tests use local HTTP servers and a simulated node registry. No Cloud credentials are needed. The publishable build goes into `dist/` separately.

## TypeDoc dependency override

The SDK maintainers should review the TypeDoc override on the next TypeDoc update or by January 16, 2027, whichever comes first. TypeDoc 0.28.16 uses `Minimatch.matchOne` for recursive directory traversal. Its requested minimatch 9.x range has [known vulnerabilities](https://github.com/advisories/GHSA-c859-jr93-m5j4), and minimatch 11 made that API private. The TypeDoc-only override selects 6.2.3, which retains the public method. ESLint uses its own 11.x dependency.

Remove the override once TypeDoc accepts a patched matcher with compatible directory traversal. Check the full npm and OSV scans, build the normal docs, and exercise both entry points with the command below. Confirm the generated documentation includes the root SDK and the contract module.

```sh
npm run build-docs -- --entryPointStrategy resolve 'src/**/index.ts'
```
