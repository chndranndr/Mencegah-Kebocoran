# Acceptance Tests (`tests/acceptance`)

Outside-in acceptance tests validating real user journeys from [../../docs/product-specs/prd.md](../../docs/product-specs/prd.md) without mocking core domain or database boundaries.

## Workflow
1. Before implementing a Phase 1–4 vertical slice, write concise acceptance tests here targeting real failure modes (e.g., float rounding drift, duplicate imports, missed `BCA <-> ShopeePay` transfer pairing, non-ACID split rollback).
2. Review and commit the failing tests first.
3. Uncomment `"tests/acceptance/"` in `.agents/hooks/safety-gate.py` (`PROTECTED_WRITE_PATHS`) once committed so long-running implementation sessions cannot weaken acceptance criteria to make tests pass.
