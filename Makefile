# Format code
fmt:
	npm run format

# Check code for lint issues
lint:
	npm run lint

# Run tests
test:
	npm test

# Run all non-mutating checks
check:
	npm run check

# Release a new version via the release-train CLI (bump/verify/...)
# AIDEV-NOTE: the old make targets published unversioned workspaces directly
# (npm publish --workspaces); the tag-driven workflow in
# openwiki/workflows/release.md is the only publish path now.
release:
	npm run release

# Apply automatic fixes
fix:
	npm run lint:fix
	npm run format

# Show available targets
help:
	@echo ""
	@echo "  fmt              Format code (biome --write)"
	@echo "  lint             Check for lint issues (biome check)"
	@echo "  fix              Apply lint + format fixes"
	@echo "  test             Run tests across all workspaces"
	@echo "  check            lint + typecheck + test (full CI pass)"
	@echo "  release          release-train CLI (bump/verify/…) — see openwiki/workflows/release.md"
	@echo "  help             Show this message"
	@echo ""

.PHONY: fmt lint test check release fix help
