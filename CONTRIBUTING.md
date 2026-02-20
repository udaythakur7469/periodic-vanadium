# Contributing to @periodic/vanadium

Thank you for your interest in contributing. This project is infrastructure-grade software — correctness, determinism, and safety are the highest priorities.

## Core Principles

Before submitting anything, internalize these rules:

1. **No race conditions** — every concurrent scenario must be considered
2. **No behavioral drift** — all adapters must behave identically at the semantic level
3. **No global state** — every exported function creates isolated instances
4. **No silent failures** — all errors must surface as `VanadiumError` with full context
5. **No memory leaks** — every engine and adapter must be cleanable
6. **Full TypeScript strict mode** — no `any`, no `!` assertions without justification

## Development Setup

```bash
git clone https://github.com/periodic-vanadium/periodic-vanadium.git
cd periodic-vanadium
npm install
npm run build
npm test
```

## Running Tests

```bash
npm test                   # Run full test suite
npm run test:ci           # CI mode with coverage enforcement (90% minimum)
npm run typecheck         # TypeScript type check
npm run lint              # ESLint
```

## Submitting a New Adapter

If you are adding a new storage adapter, it MUST:

1. Implement `StorageAdapter` fully (including `compareAndSet` if supported)
2. Produce identical `StoredRecord` shapes as all other adapters
3. Throw `VanadiumError(STORAGE_ERROR)` — never let driver errors leak
4. Include a torture test: 100 concurrent operations, same key
5. Document its peer dependency and constructor API
6. Be placed in `/src/adapters/<name>/index.ts`
7. Be exported from `package.json` `exports` field

## Commit Style

Follow [Conventional Commits](https://www.conventionalcommits.org/):

```
feat(adapters): add DynamoDB adapter
fix(lock): handle expired lock CAS race
test(idempotency): add 1000 concurrent stress test
docs(readme): add Fastify middleware example
```

## Pull Request Checklist

- [ ] All tests pass (`npm run test:ci`)
- [ ] Coverage >= 90%
- [ ] TypeScript strict mode — no new `any` types
- [ ] New features include tests
- [ ] New adapters follow cross-adapter consistency rules
- [ ] CHANGELOG.md updated
- [ ] Docs updated if public API changed

## Code of Conduct

Be respectful. Focus on correctness and safety. Disagree on technical grounds with evidence.