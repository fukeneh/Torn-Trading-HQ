# HQ draft validation plan

Do not test resets on the only copy of live data. Export a local backup and verify the downloaded JSON first. Local backups do not include server data or credentials. Obtain a server backup before testing server reset endpoints.

## Browser recovery
- Export, inspect record keys and counts, and retain a separate copy.
- In a disposable browser profile, restore the backup and compare inventory, transactions, supply batches and active opening.
- Test invalid JSON, unsupported versions, unexpected keys, cancelled restore and storage quota failure.
- Verify the pre-restore download actually completes; browsers may block downloads. Check rollback and reload.
- Confirm API credentials are not in the export.

## Accounting
- Buy at two prices; verify weighted average. Sell part, then all, then buy again.
- Verify 5% sale fee and optional anonymous fee separately.
- Check item-for-item trade valuation, unknown costs, and equipped item exclusion.
- Open paid and found packs across multiple sessions; verify cumulative totals and average cost per pack.
- Check reporting period resets preserve history and inventory, including partial server failure.

## Refresh and interface
- Verify market and bazaar timers, stale indicators and retry behavior under rate limits.
- Confirm price refresh does not change quantities or cost basis.
- Verify collapsed categories, item pictures and per-item age warning settings.
- Check 25% opportunity estimates after fees and recheck listings before purchase.
- Test on Android and desktop with slow or interrupted network.

## Release gate
Syntax checks alone are not a browser or live-data test. Keep draft changes out of production until these checks pass. Server backup/restore and live integration testing remain outstanding.
