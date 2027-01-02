## Summary
- What changed and why?

## Checklist
- [ ] Zero new npm runtime dependencies introduced in `desk-core` Node backend / `public/` frontend
- [ ] `npm run check` passes (all JS syntax, git hygiene, ignore parity & 15-file shared manifest)
- [ ] `npm test` passes (including static route-auth audit & security regressions)
- [ ] If shared files changed, ran `npm run sync-ui` (or `node scripts/sync-shared-ui.js --manifest`)
- [ ] No private LAN IPs, tokens, API keys, or keystores included
